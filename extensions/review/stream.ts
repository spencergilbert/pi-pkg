/**
 * The reviewer's `--mode json` event stream, reduced to what the caller needs.
 *
 * The reviewer runs as `pi -p --mode json …`, so stdout is strict JSONL and the
 * findings are no longer "whatever stdout said": the last assistant
 * `message_end` is the authoritative text, `agent_settled.aborted` separates a
 * cancelled review from a crashed one, and `message_update.usage` (cumulative,
 * often zero until completion) feeds the usage log.
 *
 * Framing follows Pi's own rule — split on LF only, strip one trailing CR, and
 * leave Unicode line separators alone, since they are legal inside JSON
 * strings. `readline` is deliberately not used: it splits on those separators
 * and would tear records in half.
 *
 * Progress is reduced rather than accumulated: the caller wants a footer line
 * (last tool, tool count, elapsed), the final findings, and one usage record —
 * not the transcript of a second agent.
 */

/** One raw record; the shape is Pi's, so only the fields we read are named. */
export type ReviewRecord = Record<string, unknown>;

export interface ReviewProgress {
	/** Completed tool executions, not tool calls: a retried call counts twice. */
	toolCalls: number;
	lastTool?: string;
	lastTarget?: string;
	turns: number;
	/** Cumulative provider usage; 0 until the provider reports it. */
	tokens: number;
	/** Set by the last assistant `message_end`; the review's findings. */
	findings?: string;
	stopReason?: string;
	/** `agent_settled.aborted`: the run was cancelled rather than finished. */
	aborted: boolean;
	/** Provider error text, when retries did not save the run. */
	error?: string;
}

const EMPTY: ReviewProgress = { toolCalls: 0, turns: 0, tokens: 0, aborted: false };

const MAX_TARGET_CHARS = 24;

/** Split complete records off a buffer, keeping the unterminated remainder. */
export function splitRecords(buffer: string): { records: string[]; rest: string } {
	const records: string[] = [];
	let start = 0;
	for (;;) {
		const end = buffer.indexOf("\n", start);
		if (end === -1) break;
		let line = buffer.slice(start, end);
		if (line.endsWith("\r")) line = line.slice(0, -1);
		if (line.trim()) records.push(line);
		start = end + 1;
	}
	return { records, rest: buffer.slice(start) };
}

export function parseRecord(line: string): ReviewRecord | null {
	try {
		const value: unknown = JSON.parse(line);
		return value !== null && typeof value === "object" ? (value as ReviewRecord) : null;
	} catch {
		// A torn or non-JSON line is not worth failing a review over.
		return null;
	}
}

function text(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value : undefined;
}

function usageTokens(value: unknown): number {
	if (value === null || typeof value !== "object") return 0;
	const total = (value as Record<string, unknown>).totalTokens;
	return typeof total === "number" && Number.isFinite(total) ? total : 0;
}

/** The argument that tells the reader where the tool went; args are tool-specific. */
function toolTarget(args: unknown): string | undefined {
	if (args === null || typeof args !== "object") return undefined;
	const fields = args as Record<string, unknown>;
	const raw = text(fields.path) ?? text(fields.pattern) ?? text(fields.command);
	if (!raw) return undefined;
	const first = raw.split("\n")[0] ?? "";
	return first.length > MAX_TARGET_CHARS ? `${first.slice(0, MAX_TARGET_CHARS - 1)}…` : first;
}

function messageText(message: unknown): string | undefined {
	if (message === null || typeof message !== "object") return undefined;
	const content = (message as Record<string, unknown>).content;
	if (!Array.isArray(content)) return undefined;
	const joined = content
		.map((part) => (part !== null && typeof part === "object" && text((part as Record<string, unknown>).text)) ?? "")
		.join("\n")
		.trim();
	return joined || undefined;
}

/** Fold one record into the progress. Returns the same object when nothing changed. */
export function progressFrom(progress: ReviewProgress, record: ReviewRecord): ReviewProgress {
	switch (record.type) {
		// Only `start` carries `args`: the end event has the result, the name,
		// and a duration, so the target must be captured here or never at all.
		case "tool_execution_start":
			return {
				...progress,
				lastTool: text(record.toolName) ?? progress.lastTool,
				lastTarget: toolTarget(record.args) ?? progress.lastTarget,
			};
		case "tool_execution_end":
			return {
				...progress,
				toolCalls: progress.toolCalls + 1,
				lastTool: text(record.toolName) ?? progress.lastTool,
			};
		case "turn_end":
			return { ...progress, turns: progress.turns + 1 };
		case "message_update": {
			const tokens = usageTokens(record.usage);
			return tokens > progress.tokens ? { ...progress, tokens } : progress;
		}
		case "message_end": {
			const message = record.message;
			if (message === null || typeof message !== "object") return progress;
			const fields = message as Record<string, unknown>;
			if (fields.role !== "assistant") return progress;
			const stopReason = text(fields.stopReason) ?? progress.stopReason;
			return {
				...progress,
				// The authoritative text; a retried run's later message wins. An
				// errored message clears what came before: narration is not findings.
				findings: stopReason === "error" ? undefined : (messageText(message) ?? progress.findings),
				stopReason,
				tokens: usageTokens(fields.usage) || progress.tokens,
			};
		}
		case "auto_retry_end":
			return record.success === false
				? { ...progress, error: text(record.finalError) ?? "the run failed after retries" }
				: progress;
		case "agent_settled":
			return { ...progress, aborted: record.aborted === true };
		default:
			return progress;
	}
}

export function initialProgress(): ReviewProgress {
	return EMPTY;
}

/** Fold a whole recorded stream; the spawn path folds record by record instead. */
export function reduceStream(records: string[]): ReviewProgress {
	let progress = EMPTY;
	for (const line of records) {
		const record = parseRecord(line);
		if (record) progress = progressFrom(progress, record);
	}
	return progress;
}

/** `42s`, `1m12s`: coarse enough to not redraw for a tenth of a second. */
export function formatElapsed(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${seconds % 60}s`;
}

/**
 * The footer line: one place, evidence of life. It names the last tool and its
 * target so a review reading the wrong files is visible early, which is the
 * reason to watch at all.
 */
export function statusLine(progress: ReviewProgress, elapsedMs: number): string {
	const parts: string[] = [];
	if (progress.lastTool) parts.push(`${progress.lastTool}${progress.lastTarget ? ` ${progress.lastTarget}` : ""}`);
	if (progress.toolCalls > 0) parts.push(`${progress.toolCalls} ${progress.toolCalls === 1 ? "tool" : "tools"}`);
	if (progress.tokens > 0) parts.push(`${Math.round(progress.tokens / 100) / 10}k tok`);
	parts.push(formatElapsed(elapsedMs));
	return `review: ${parts.join(" · ")}`;
}

/** One JSONL record per review, written where the reviewer sessions live. */
export interface ReviewUsageEntry {
	at: number;
	baseline: string;
	model?: string;
	thinking?: string;
	durationMs: number;
	toolCalls: number;
	turns: number;
	tokens: number;
	/** `ok`, `aborted`, `timeout`, or `failed`. */
	outcome: "ok" | "aborted" | "timeout" | "failed";
	/** The findings are marked incomplete: an early exit or a length stop. */
	partial?: boolean;
	exitCode?: number;
	findingsChars: number;
	session?: string;
}

export function usageLine(entry: ReviewUsageEntry): string {
	return `${JSON.stringify(entry)}\n`;
}
