/**
 * Compaction extension
 *
 * Reuses the provider prompt cache for compaction summaries, and measures
 * every compaction regardless of provider. Currently the takeover targets
 * Gufo over `openai-completions`; all other models fall through to Pi's
 * default compaction while still getting timing/cache statistics.
 *
 * On Gufo, Pi's default compaction misses the cache because it changes the
 * system prompt and repacks the conversation into one user message. This
 * extension records the last real Gufo request body, then at compaction time
 * clones it, appends one summary instruction, sets `cache_capture: false`, and
 * sends it directly so the cached prefix is preserved without writing new
 * checkpoints from the one-off summary. Every guard, HTTP/stream error,
 * timeout, non-`stop` finish, or tool call falls back to Pi's default
 * compaction; Esc cancels the in-flight request.
 *
 * Measurements are written as hidden `compaction-stats` session entries and
 * shown as a TUI notification for every compaction, including fallback and
 * non-Gufo runs.
 *
 * Inspired by [jagdeepsinghdev/pi-prefix-cache-compaction
 * `src/core.ts`](https://github.com/jagdeepsinghdev/pi-prefix-cache-compaction/blob/master/src/core.ts)
 * (MIT, Copyright (c) 2026 jagdeep Singh) — streaming over node:http with an
 * idle timer, prompt-field assertion, and request-time auth.
 * Inspired by [yuan-/pi-kvc `kvc.ts`](https://github.com/yuan-/pi-kvc/blob/main/kvc.ts)
 * (MIT, Copyright (c) 2026 yuan-) — one-file shape and automatic compaction
 * trigger.
 */

import * as http from "node:http";
import * as https from "node:https";
import { StringDecoder } from "node:string_decoder";
import { isDeepStrictEqual } from "node:util";

import type { Usage } from "@earendil-works/pi-ai";
import type {
	ExtensionAPI,
	ExtensionContext,
	FileOperations,
	SessionBeforeCompactEvent,
	SessionBeforeCompactResult,
	SessionCompactEvent,
	SessionCompactFailedEvent,
} from "@earendil-works/pi-coding-agent";

const TARGET_PROVIDER = "gufo";
const TARGET_API = "openai-completions";
export const STATS_ENTRY_TYPE = "compaction-stats";
export const IDLE_TIMEOUT_MS = 20 * 60 * 1000;
const TOKEN_MARGIN = 1024;

const SUMMARIZATION_PROMPT = `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work.

Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

const SPLIT_TURN_NOTE = `Note: the conversation may end partway through an ongoing turn. Capture the user's request and progress in that turn as well.`;

type CompactionReason = "manual" | "threshold" | "overflow";
type Outcome = "ok" | "failed" | "aborted";

export interface RawGufoTimings {
	cache_n?: number;
	prompt_n?: number;
}

interface RecordedRequest {
	body: Record<string, unknown>;
	leafId: string | null;
	provider: string;
	modelId: string;
}

export interface RecordedRequestInfo {
	leafId: string | null;
	provider: string;
	modelId: string;
}

interface PendingCompaction {
	startedAt: number;
	reason: CompactionReason;
	provider?: string;
	model?: string;
	tokensBefore: number;
	fallbackReason?: string;
	usage?: Usage;
	timings?: RawGufoTimings;
}

export interface CompactionStats {
	timestamp: number;
	outcome: Outcome;
	reason: CompactionReason;
	provider?: string;
	model?: string;
	tokensBefore: number;
	durationMs: number;
	fromExtension: boolean;
	fallbackReason?: string;
	usage?: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		promptTokens: number;
		cacheHitRatio: number;
	};
	timings?: {
		cacheN: number;
		promptN: number;
	};
	error?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cloneJson<T>(value: T): T {
	return JSON.parse(JSON.stringify(value)) as T;
}

function num(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function isTargetModel(model: { provider?: string; api?: string } | undefined): boolean {
	return model?.provider === TARGET_PROVIDER && model?.api === TARGET_API;
}

function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : ""))
		.join("");
}

/** Skip Pi's summarizer and branch-summary requests when recording real turns. */
export function isSummarizerPayload(payload: unknown): boolean {
	if (!isRecord(payload) || !Array.isArray(payload.messages)) return false;
	for (const message of payload.messages) {
		if (!isRecord(message)) continue;
		if (
			(message.role === "system" || message.role === "developer") &&
			contentText(message.content).includes("context summarization assistant")
		) {
			return true;
		}
	}
	if (payload.messages.length === 1) {
		const only = payload.messages[0];
		if (
			isRecord(only) &&
			only.role === "user" &&
			contentText(only.content).trimStart().startsWith("<conversation>")
		) {
			return true;
		}
	}
	return false;
}

export function buildSummaryInstruction(customInstructions?: string, isSplitTurn = false): string {
	let prompt = SUMMARIZATION_PROMPT;
	if (isSplitTurn) prompt += `\n\n${SPLIT_TURN_NOTE}`;
	if (customInstructions?.trim()) prompt += `\n\nAdditional focus: ${customInstructions.trim()}`;
	return prompt;
}

function outputCapField(body: Record<string, unknown>): "max_completion_tokens" | "max_tokens" | undefined {
	if ("max_completion_tokens" in body) return "max_completion_tokens";
	if ("max_tokens" in body) return "max_tokens";
	return undefined;
}

/**
 * Clone a recorded request, switch it to streaming with cache capture off,
 * append exactly one summary instruction, and assert every other field is
 * byte-identical. Throws when the request cannot be safely constructed.
 */
export function buildSummaryRequest(
	recordedBody: unknown,
	instruction: string,
	maxTokens?: number,
): Record<string, unknown> {
	if (!isRecord(recordedBody) || !Array.isArray(recordedBody.messages)) {
		throw new Error("recorded request has no messages");
	}
	if (!instruction.trim()) throw new Error("summary instruction is empty");

	const original = cloneJson(recordedBody) as Record<string, unknown>;
	const next = cloneJson(original) as Record<string, unknown>;
	const nextMessages = next.messages as unknown[];
	nextMessages.push({ role: "user", content: instruction });
	next.stream = true;
	next.cache_capture = false;

	const capKey = outputCapField(original);
	if (capKey && maxTokens !== undefined) next[capKey] = maxTokens;

	assertSummaryRequest(original, next, instruction, capKey);
	return next;
}

export function assertSummaryRequest(
	recorded: Record<string, unknown>,
	next: Record<string, unknown>,
	instruction: string,
	capKey?: "max_completion_tokens" | "max_tokens",
): void {
	const allowed = new Set(["stream", "cache_capture"]);
	if (capKey) allowed.add(capKey);

	for (const key of Object.keys(recorded)) {
		if (allowed.has(key) || key === "messages") continue;
		if (!isDeepStrictEqual(recorded[key], next[key])) {
			throw new Error(`prompt field changed: ${key}`);
		}
	}
	for (const key of Object.keys(next)) {
		if (key in recorded) continue;
		if (!allowed.has(key)) throw new Error(`unexpected added field: ${key}`);
	}

	const recordedMessages = recorded.messages;
	const nextMessages = next.messages;
	if (!Array.isArray(recordedMessages) || !Array.isArray(nextMessages)) {
		throw new Error("messages missing");
	}
	if (nextMessages.length !== recordedMessages.length + 1) {
		throw new Error("expected exactly one appended message");
	}
	if (!isDeepStrictEqual(nextMessages.slice(0, -1), recordedMessages)) {
		throw new Error("recorded messages changed");
	}
	const added = nextMessages[nextMessages.length - 1];
	if (!isDeepStrictEqual(added, { role: "user", content: instruction })) {
		throw new Error("appended message is not the summary instruction");
	}
	if (next.stream !== true) throw new Error("stream must be enabled");
	if (next.cache_capture !== false) throw new Error("cache_capture must be disabled");
}

export interface RecordedGuardInput {
	reason: CompactionReason;
	model: { provider?: string; id?: string; api?: string } | undefined;
	recorded: RecordedRequestInfo | undefined;
	branchEntries: { id: string; type?: string }[];
	firstKeptEntryId: string;
}

/**
 * Return a fallback reason, or undefined when the recording is safe to
 * resend. Anything that could put the summary on the wrong branch or omit
 * messages Pi intends to summarize must step aside.
 */
export function guardRecordedRequest(input: RecordedGuardInput): string | undefined {
	if (input.reason === "overflow") return "overflow";
	if (!input.model) return "no-model";
	if (!isTargetModel(input.model)) return "not-target-provider";
	if (!input.recorded) return "no-recording";
	if (
		input.recorded.provider !== input.model.provider ||
		input.recorded.modelId !== input.model.id
	) {
		return "model-changed";
	}
	if (!input.recorded.leafId) return "no-leaf";

	const recordIndex = input.branchEntries.findIndex((entry) => entry.id === input.recorded?.leafId);
	if (recordIndex === -1) return "branch-changed";
	const firstKeptIndex = input.branchEntries.findIndex((entry) => entry.id === input.firstKeptEntryId);
	if (firstKeptIndex === -1) return "kept-entry-missing";
	if (firstKeptIndex > recordIndex + 1) return "context-changed";

	for (let i = recordIndex + 1; i < input.branchEntries.length; i++) {
		const entry = input.branchEntries[i];
		if (entry?.type === "context_edit" || entry?.type === "compaction") return "context-changed";
	}
	return undefined;
}

export function summaryTokenCap(
	model: { maxTokens?: number; contextWindow?: number },
	tokensBefore: number,
): number | null {
	const maxTokens = typeof model.maxTokens === "number" && model.maxTokens > 0 ? model.maxTokens : undefined;
	const contextWindow =
		typeof model.contextWindow === "number" && model.contextWindow > 0 ? model.contextWindow : undefined;
	if (contextWindow !== undefined) {
		const available = contextWindow - tokensBefore - TOKEN_MARGIN;
		if (available < 1) return null;
		return maxTokens !== undefined ? Math.min(maxTokens, available) : available;
	}
	return maxTokens ?? null;
}

export function computeFileLists(fileOps: Pick<FileOperations, "read" | "written" | "edited">): {
	readFiles: string[];
	modifiedFiles: string[];
} {
	const modified = new Set([...fileOps.edited, ...fileOps.written]);
	const readOnly = [...fileOps.read].filter((file) => !modified.has(file)).sort();
	const modifiedFiles = [...modified].sort();
	return { readFiles: readOnly, modifiedFiles };
}

export function formatFileOperations(readFiles: string[], modifiedFiles: string[]): string {
	const sections: string[] = [];
	if (readFiles.length > 0) sections.push(`<read-files>\n${readFiles.join("\n")}\n</read-files>`);
	if (modifiedFiles.length > 0) sections.push(`<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>`);
	if (sections.length === 0) return "";
	return `\n\n${sections.join("\n\n")}`;
}

export interface SummaryStreamState {
	text: string;
	finishReason: string | null;
	toolCall: boolean;
	usage: Record<string, unknown> | null;
	timings: RawGufoTimings | null;
	done: boolean;
	error?: string;
}

export function createSummaryStreamState(): SummaryStreamState {
	return { text: "", finishReason: null, toolCall: false, usage: null, timings: null, done: false };
}

export function feedSseLine(state: SummaryStreamState, rawLine: string): void {
	const line = rawLine.replace(/\r$/, "");
	if (!line.startsWith("data:")) return;
	const data = line.slice(5).trim();
	if (!data) return;
	if (data === "[DONE]") {
		state.done = true;
		return;
	}
	let chunk: unknown;
	try {
		chunk = JSON.parse(data);
	} catch {
		state.error = "invalid JSON chunk";
		return;
	}
	if (!isRecord(chunk)) return;
	if (isRecord(chunk.error)) {
		const message = typeof chunk.error.message === "string" ? chunk.error.message : "provider stream error";
		state.error = message;
		return;
	}
	if (isRecord(chunk.usage)) state.usage = chunk.usage;
	if (isRecord(chunk.timings)) {
		const cache = num(chunk.timings.cache_n);
		const prompt = num(chunk.timings.prompt_n);
		state.timings = {
			...(cache !== undefined ? { cache_n: cache } : {}),
			...(prompt !== undefined ? { prompt_n: prompt } : {}),
		};
	}

	if (!Array.isArray(chunk.choices)) return;
	for (const choice of chunk.choices) {
		if (!isRecord(choice)) continue;
		const delta = isRecord(choice.delta) ? choice.delta : isRecord(choice.message) ? choice.message : undefined;
		if (delta) {
			const text = contentText(delta.content);
			if (text) state.text += text;
			if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) state.toolCall = true;
			if (isRecord(delta.function_call)) state.toolCall = true;
		}
		if (typeof choice.finish_reason === "string") state.finishReason = choice.finish_reason;
	}
}

export function rawUsageToUsage(
	rawUsage: Record<string, unknown> | null,
	timings: RawGufoTimings | null,
): Usage {
	const promptDetails = isRecord(rawUsage?.prompt_tokens_details) ? rawUsage.prompt_tokens_details : undefined;
	const completionDetails = isRecord(rawUsage?.completion_tokens_details)
		? rawUsage.completion_tokens_details
		: undefined;

	const cacheReadRaw =
		timings?.cache_n ??
		num(promptDetails?.cached_tokens) ??
		num(rawUsage?.prompt_cache_hit_tokens) ??
		num(rawUsage?.cached_tokens) ??
		0;
	const timingsTotal = (timings?.cache_n ?? 0) + (timings?.prompt_n ?? 0);
	const promptTotal = num(rawUsage?.prompt_tokens) ?? timingsTotal;
	const cacheRead = Math.max(0, Math.min(cacheReadRaw, promptTotal));
	const cacheWrite = Math.max(0, num(promptDetails?.cache_write_tokens) ?? 0);
	const input = Math.max(0, promptTotal - cacheRead - cacheWrite);
	const output = Math.max(0, num(rawUsage?.completion_tokens) ?? 0);
	const reasoning = num(completionDetails?.reasoning_tokens);

	const usage: Usage = {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens: input + output + cacheRead + cacheWrite,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	if (reasoning !== undefined) usage.reasoning = reasoning;
	return usage;
}

export type SummaryResult =
	| { ok: true; text: string; usage?: Usage; timings?: RawGufoTimings }
	| { ok: false; reason: string };

export function extractSummaryResult(state: SummaryStreamState): SummaryResult {
	if (state.error) return { ok: false, reason: `stream: ${state.error}` };
	if (state.toolCall) return { ok: false, reason: "tool-call" };
	if (state.finishReason !== "stop") {
		return { ok: false, reason: state.finishReason ? `finish: ${state.finishReason}` : "no-finish" };
	}
	const text = state.text.trim();
	if (!text) return { ok: false, reason: "empty-summary" };
	const usage =
		state.usage || state.timings ? rawUsageToUsage(state.usage, state.timings) : undefined;
	return {
		ok: true,
		text,
		...(usage ? { usage } : {}),
		...(state.timings ? { timings: state.timings } : {}),
	};
}

export interface CompactionStatsInput {
	startedAt: number;
	now: number;
	outcome: Outcome;
	reason: CompactionReason;
	provider?: string;
	model?: string;
	tokensBefore: number;
	fromExtension: boolean;
	fallbackReason?: string;
	usage?: Usage;
	timings?: RawGufoTimings;
	error?: string;
}

export function buildCompactionStats(input: CompactionStatsInput): CompactionStats {
	const stats: CompactionStats = {
		timestamp: input.now,
		outcome: input.outcome,
		reason: input.reason,
		tokensBefore: input.tokensBefore,
		durationMs: Math.max(0, input.now - input.startedAt),
		fromExtension: input.fromExtension,
	};
	if (input.provider) stats.provider = input.provider;
	if (input.model) stats.model = input.model;
	if (input.fallbackReason) stats.fallbackReason = input.fallbackReason;
	if (input.error) stats.error = input.error;
	if (input.usage) {
		const promptTokens = input.usage.input + input.usage.cacheRead + input.usage.cacheWrite;
		stats.usage = {
			input: input.usage.input,
			output: input.usage.output,
			cacheRead: input.usage.cacheRead,
			cacheWrite: input.usage.cacheWrite,
			promptTokens,
			cacheHitRatio: promptTokens > 0 ? input.usage.cacheRead / promptTokens : 0,
		};
	}
	if (input.timings) {
		const cacheN = input.timings.cache_n ?? input.usage?.cacheRead ?? 0;
		const promptN = input.timings.prompt_n ?? input.usage?.input ?? 0;
		stats.timings = { cacheN, promptN };
	}
	return stats;
}

function formatDuration(ms: number): string {
	if (ms < 1000) return `${Math.round(ms)}ms`;
	const seconds = ms / 1000;
	if (seconds < 60) return `${seconds.toFixed(1)}s`;
	return `${Math.floor(seconds / 60)}m${Math.round(seconds % 60)}s`;
}

function formatCount(tokens: number): string {
	if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
	if (tokens >= 1000) return `${Math.round(tokens / 1000)}k`;
	return `${tokens}`;
}

export function formatCompactionStats(stats: CompactionStats): string {
	const status = stats.outcome === "ok" ? "Compaction" : `Compaction ${stats.outcome}`;
	const source = stats.fromExtension
		? "extension"
		: stats.fallbackReason
			? `fallback: ${stats.fallbackReason}`
			: "default";
	const model = [stats.provider, stats.model].filter(Boolean).join("/") || "unknown";
	const hit = stats.usage
		? `${formatCount(stats.usage.cacheRead)}/${formatCount(stats.usage.promptTokens)} (${(stats.usage.cacheHitRatio * 100).toFixed(1)}%)`
		: "n/a";
	const gufo =
		stats.timings !== undefined ? ` · cache_n=${stats.timings.cacheN} prompt_n=${stats.timings.promptN}` : "";
	const error = stats.error ? ` · ${stats.error}` : "";
	return `${status} ${formatDuration(stats.durationMs)} · ${stats.reason} · ${model} · ${source} · ${formatCount(stats.tokensBefore)} before · cache ${hit}${gufo}${error}`;
}

export function chatCompletionsUrl(baseUrl: string): string {
	const base = baseUrl.replace(/\/+$/, "");
	if (base.endsWith("/chat/completions")) return base;
	return `${base}/chat/completions`;
}

function buildRequestHeaders(
	authHeaders: Record<string, string | null> | undefined,
	apiKey: string | undefined,
): Record<string, string> {
	const headers: Record<string, string> = {};
	let hasAuthorization = false;
	for (const [key, value] of Object.entries(authHeaders ?? {})) {
		if (typeof value !== "string") continue;
		headers[key] = value;
		if (key.toLowerCase() === "authorization") hasAuthorization = true;
	}
	if (!hasAuthorization && apiKey) headers.Authorization = `Bearer ${apiKey}`;
	for (const key of Object.keys(headers)) {
		const lower = key.toLowerCase();
		if (lower === "content-type" || lower === "accept" || lower === "content-length") delete headers[key];
	}
	headers["Content-Type"] = "application/json";
	headers["Accept"] = "text/event-stream";
	return headers;
}

type PostSummaryResult =
	| { kind: "summary"; text: string; usage?: Usage; timings?: RawGufoTimings }
	| { kind: "fallback"; reason: string }
	| { kind: "cancel" };

function postSummary(options: {
	url: string;
	headers: Record<string, string>;
	body: Record<string, unknown>;
	signal: AbortSignal;
}): Promise<PostSummaryResult> {
	return new Promise((resolve) => {
		let settled = false;
		let request: http.ClientRequest | undefined;
		let timer: NodeJS.Timeout | undefined;

		const finish = (result: PostSummaryResult) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			options.signal.removeEventListener("abort", onAbort);
			resolve(result);
		};

		const onAbort = () => {
			finish({ kind: "cancel" });
			request?.destroy();
		};

		const touch = () => {
			if (settled) return;
			if (timer) clearTimeout(timer);
			timer = setTimeout(() => {
				finish({ kind: "fallback", reason: "timeout" });
				request?.destroy();
			}, IDLE_TIMEOUT_MS);
			timer.unref?.();
		};

		if (options.signal.aborted) {
			finish({ kind: "cancel" });
			return;
		}
		options.signal.addEventListener("abort", onAbort, { once: true });

		let url: URL;
		try {
			url = new URL(options.url);
		} catch (error) {
			finish({
				kind: "fallback",
				reason: `bad-url: ${error instanceof Error ? error.message : String(error)}`,
			});
			return;
		}
		if (url.protocol !== "http:" && url.protocol !== "https:") {
			finish({ kind: "fallback", reason: `unsupported-url: ${url.protocol}` });
			return;
		}

		const payload = Buffer.from(JSON.stringify(options.body));
		const headers = { ...options.headers, "Content-Length": String(payload.length) };
		const client = url.protocol === "https:" ? https : http;
		touch();

		request = client.request(url, { method: "POST", headers }, (response) => {
			touch();
			const status = response.statusCode ?? 0;
			if (status < 200 || status >= 300) {
				let detail = "";
				response.setEncoding("utf8");
				response.on("data", (chunk: string) => {
					if (detail.length < 2048) detail += chunk;
				});
				response.on("end", () => {
					const trimmed = detail.replace(/\s+/g, " ").trim().slice(0, 200);
					finish({ kind: "fallback", reason: `http ${status}${trimmed ? `: ${trimmed}` : ""}` });
				});
				response.on("error", (error) => {
					finish({ kind: "fallback", reason: `http ${status}: ${error.message}` });
				});
				return;
			}

			const state = createSummaryStreamState();
			const decoder = new StringDecoder("utf8");
			let buffer = "";

			const consume = (line: string) => {
				feedSseLine(state, line);
				if (state.error) {
					finish({ kind: "fallback", reason: `stream: ${state.error}` });
					request?.destroy();
					return true;
				}
				if (state.done) {
					const result = extractSummaryResult(state);
					if (result.ok) {
						finish({
							kind: "summary",
							text: result.text,
							...(result.usage ? { usage: result.usage } : {}),
							...(result.timings ? { timings: result.timings } : {}),
						});
					} else {
						finish({ kind: "fallback", reason: result.reason });
					}
					request?.destroy();
					return true;
				}
				return false;
			};

			response.on("data", (chunk: Buffer) => {
				touch();
				buffer += decoder.write(chunk);
				let newline = buffer.indexOf("\n");
				while (newline >= 0) {
					const line = buffer.slice(0, newline);
					buffer = buffer.slice(newline + 1);
					if (consume(line)) return;
					newline = buffer.indexOf("\n");
				}
			});
			response.on("end", () => {
				buffer += decoder.end();
				if (buffer.trim() && !settled) feedSseLine(state, buffer);
				if (settled) return;
				const result = extractSummaryResult(state);
				if (result.ok) {
					finish({
						kind: "summary",
						text: result.text,
						...(result.usage ? { usage: result.usage } : {}),
						...(result.timings ? { timings: result.timings } : {}),
					});
				} else {
					finish({ kind: "fallback", reason: result.reason });
				}
			});
			response.on("error", (error) => {
				finish({ kind: "fallback", reason: `stream: ${error.message}` });
			});
			response.on("aborted", () => {
				finish({ kind: "fallback", reason: "stream-aborted" });
			});
		});

		request.on("error", (error) => {
			if (options.signal.aborted) finish({ kind: "cancel" });
			else finish({ kind: "fallback", reason: `http: ${error.message}` });
		});
		request.end(payload);
	});
}

type TakeoverResult =
	| {
			kind: "compaction";
			compaction: NonNullable<SessionBeforeCompactResult["compaction"]>;
			timings?: RawGufoTimings;
	  }
	| { kind: "cancel" }
	| { kind: "fallback"; reason: string };

async function tryHandleCompaction(
	event: SessionBeforeCompactEvent,
	ctx: ExtensionContext,
	pending: PendingCompaction,
): Promise<TakeoverResult> {
	const sessionId = ctx.sessionManager.getSessionId();
	const recorded = recordedBySession.get(sessionId);
	const guard = guardRecordedRequest({
		reason: event.reason,
		model: ctx.model,
		recorded,
		branchEntries: event.branchEntries,
		firstKeptEntryId: event.preparation.firstKeptEntryId,
	});
	if (guard) return { kind: "fallback", reason: guard };
	if (!recorded || !ctx.model) return { kind: "fallback", reason: "no-recording" };

	const cap = summaryTokenCap(ctx.model, event.preparation.tokensBefore);
	if (cap === null) return { kind: "fallback", reason: "context-full" };

	const instruction = buildSummaryInstruction(event.customInstructions, event.preparation.isSplitTurn);
	let body: Record<string, unknown>;
	try {
		body = buildSummaryRequest(recorded.body, instruction, cap);
	} catch (error) {
		return {
			kind: "fallback",
			reason: `request-check: ${error instanceof Error ? error.message : String(error)}`,
		};
	}

	let auth: Awaited<ReturnType<ExtensionContext["modelRegistry"]["getApiKeyAndHeaders"]>>;
	try {
		auth = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model);
	} catch (error) {
		return {
			kind: "fallback",
			reason: `auth: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	if (!auth.ok) return { kind: "fallback", reason: `auth: ${auth.error}` };

	const baseUrl = auth.baseUrl ?? ctx.model.baseUrl;
	const posted = await postSummary({
		url: chatCompletionsUrl(baseUrl),
		headers: buildRequestHeaders(auth.headers, auth.apiKey),
		body,
		signal: event.signal,
	});
	if (posted.kind === "cancel") return posted;
	if (posted.kind === "fallback") return posted;

	const { readFiles, modifiedFiles } = computeFileLists(event.preparation.fileOps);
	const summary = posted.text + formatFileOperations(readFiles, modifiedFiles);
	return {
		kind: "compaction",
		timings: posted.timings,
		compaction: {
			summary,
			firstKeptEntryId: event.preparation.firstKeptEntryId,
			tokensBefore: event.preparation.tokensBefore,
			usage: posted.usage,
			details: { readFiles, modifiedFiles },
		},
	};
}

const recordedBySession = new Map<string, RecordedRequest>();
const pendingBySession = new Map<string, PendingCompaction>();

function notifyStats(ctx: ExtensionContext, stats: CompactionStats): void {
	if (ctx.mode !== "tui") return;
	try {
		ctx.ui.notify(formatCompactionStats(stats), stats.outcome === "ok" ? "info" : "warning");
	} catch {
		// Metrics must never break compaction.
	}
}

function persistStats(pi: ExtensionAPI, stats: CompactionStats): void {
	try {
		pi.appendEntry(STATS_ENTRY_TYPE, stats);
	} catch {
		// Metrics must never break compaction.
	}
}

export default function compactionExtension(pi: ExtensionAPI) {
	pi.on("before_provider_request", (event, ctx) => {
		if (!isTargetModel(ctx.model)) return;
		const payload = event.payload;
		if (!isRecord(payload) || !Array.isArray(payload.messages)) return;
		if (isSummarizerPayload(payload)) return;
		const model = ctx.model;
		if (!model) return;
		let body: Record<string, unknown>;
		try {
			body = cloneJson(payload) as Record<string, unknown>;
		} catch {
			return;
		}
		recordedBySession.set(ctx.sessionManager.getSessionId(), {
			body,
			leafId: ctx.sessionManager.getLeafId(),
			provider: model.provider,
			modelId: model.id,
		});
	});

	pi.on("session_before_compact", async (event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId();
		const pending: PendingCompaction = {
			startedAt: Date.now(),
			reason: event.reason,
			provider: ctx.model?.provider,
			model: ctx.model?.id,
			tokensBefore: event.preparation.tokensBefore,
		};
		pendingBySession.set(sessionId, pending);

		try {
			const result = await tryHandleCompaction(event, ctx, pending);
			if (result.kind === "cancel") {
				pending.fallbackReason = "cancelled";
				return { cancel: true };
			}
			if (result.kind === "fallback") {
				pending.fallbackReason = result.reason;
				return undefined;
			}
			pending.timings = result.timings;
			pending.usage = result.compaction.usage;
			return { compaction: result.compaction };
		} catch (error) {
			pending.fallbackReason = `error: ${error instanceof Error ? error.message : String(error)}`;
			return undefined;
		}
	});

	pi.on("session_compact", (event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId();
		const pending = pendingBySession.get(sessionId);
		pendingBySession.delete(sessionId);
		recordedBySession.delete(sessionId);
		const stats = buildCompactionStats({
			startedAt: pending?.startedAt ?? Date.now(),
			now: Date.now(),
			outcome: "ok",
			reason: event.reason,
			provider: pending?.provider ?? ctx.model?.provider,
			model: pending?.model ?? ctx.model?.id,
			tokensBefore: pending?.tokensBefore ?? event.compactionEntry.tokensBefore,
			fromExtension: event.fromExtension,
			fallbackReason: event.fromExtension ? undefined : pending?.fallbackReason,
			usage: pending?.usage ?? event.compactionEntry.usage,
			timings: pending?.timings,
		});
		persistStats(pi, stats);
		notifyStats(ctx, stats);
	});

	pi.on("session_compact_failed", (event: SessionCompactFailedEvent, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId();
		const pending = pendingBySession.get(sessionId);
		pendingBySession.delete(sessionId);
		const outcome: Outcome = event.aborted ? "aborted" : "failed";
		const stats = buildCompactionStats({
			startedAt: pending?.startedAt ?? Date.now(),
			now: Date.now(),
			outcome,
			reason: event.reason,
			provider: pending?.provider ?? ctx.model?.provider,
			model: pending?.model ?? ctx.model?.id,
			tokensBefore: pending?.tokensBefore ?? 0,
			fromExtension: event.fromExtension,
			fallbackReason: pending?.fallbackReason ?? (event.aborted ? "cancelled" : undefined),
			error: event.errorMessage ?? (event.aborted ? undefined : "compaction failed"),
			timings: pending?.timings,
		});
		persistStats(pi, stats);
		notifyStats(ctx, stats);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId();
		recordedBySession.delete(sessionId);
		pendingBySession.delete(sessionId);
	});
}
