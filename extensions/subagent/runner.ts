/**
 * Subagent — child process runner, tool ceiling, depth guard, and arg builder.
 *
 * Children run `pi --mode json -p` in a separate process with a persistent
 * session under `<session base>/subagent/`. Effective tools are capped to the
 * parent session's active tools; when that set cannot reach MCP, `--no-mcp`
 * prevents MCP/codemode from auto-activating extra reach. The depth guard is
 * passed to children as `PI_SUBAGENT_DEPTH`.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	type JsonAgentSessionEvent,
	truncateHead,
} from "@earendil-works/pi-coding-agent";

import type { AgentConfig, AgentSource } from "./agents.ts";
import { findSessionFile, readSessionId } from "./sessions.ts";
import {
	emptyTaskUsage,
	isNewMessage,
	taskUsageFromMessages,
	type TaskUsage,
} from "./usage.ts";

export const MAX_PARALLEL_TASKS = 8;
export const MAX_CONCURRENCY = 4;
export const SUBAGENT_MAX_DEPTH = 1;
export const PER_TASK_OUTPUT_CAP = 50 * 1024;
const TRUNCATION_NOTICE_RESERVE = 256;
const KILL_GRACE_MS = 5_000;

export type ChildStatus = "pending" | "running" | "completed" | "failed" | "aborted";

export interface SingleResult {
	agent: string;
	agentSource: AgentSource | "unknown";
	task: string;
	status: ChildStatus;
	exitCode: number | null;
	messages: Message[];
	stderr: string;
	usage: TaskUsage;
	model?: string;
	provider?: string;
	thinkingLevel?: ThinkingLevel;
	stopReason?: string;
	errorMessage?: string;
	terminationSignal?: NodeJS.Signals;
	step?: number;
	sessionId?: string;
	sessionFile?: string;
	cwd?: string;
	toolsRequested?: string[];
	toolsEffective?: string[];
	droppedTools?: string[];
	/** Spawn start (ms); replayed messages older than this are ignored. */
	startedAt?: number;
}

export interface SubagentDetails {
	mode: "single" | "parallel" | "chain";
	results: SingleResult[];
	isError: boolean;
}

export type OnUpdateCallback = (partial: {
	content: Array<{ type: "text"; text: string }>;
	details: SubagentDetails;
}) => void;

export interface DispatchDefaults {
	model?: string;
	thinkingLevel?: ThinkingLevel;
}

export interface ChildDispatch {
	model?: string;
	thinking?: ThinkingLevel;
}

/** Parse `PI_SUBAGENT_DEPTH`, treating malformed values as root (0). */
export function parseSubagentDepth(env: NodeJS.ProcessEnv = process.env): number {
	const raw = env.PI_SUBAGENT_DEPTH;
	if (raw === undefined || raw.trim() === "") return 0;
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 0;
}

export function isDepthBlocked(env: NodeJS.ProcessEnv = process.env): boolean {
	// Phase 1 fixes the limit at one level: children never delegate further.
	return parseSubagentDepth(env) >= SUBAGENT_MAX_DEPTH;
}

export function childEnv(
	baseEnv: NodeJS.ProcessEnv = process.env,
	currentDepth: number = parseSubagentDepth(baseEnv),
): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...baseEnv };
	// Shell-tool session variables describe the parent session; never let them
	// leak into a child whose model/session are set explicitly on the command line.
	for (const key of ["PI_SESSION_FILE", "PI_SESSION_ID", "PI_PROVIDER", "PI_MODEL", "PI_REASONING_LEVEL"]) {
		delete env[key];
	}
	env.PI_SUBAGENT_DEPTH = String(currentDepth + 1);
	return env;
}

const MCP_REACH_TOOLS = new Set([
	"codemode",
	"tool_search",
	"list_mcp_resources",
	"list_mcp_resource_templates",
	"read_mcp_resource",
]);

export function isMcpReachTool(name: string): boolean {
	return MCP_REACH_TOOLS.has(name) || name.startsWith("mcp__");
}

export interface EffectiveTools {
	requested?: string[];
	effective: string[];
	dropped: string[];
}

const CHILD_STRIPPED_TOOLS = new Set(["subagent", "ask_user"]);

/**
 * Intersect an agent's tool list with the parent's active tools. `subagent` and
 * `ask_user` are always stripped: children cannot delegate further and cannot
 * show an interactive question UI in non-TUI child sessions.
 */
export function effectiveChildTools(
	agentTools: string[] | undefined,
	parentActiveTools: string[],
): EffectiveTools {
	const parent = parentActiveTools.filter((name) => !CHILD_STRIPPED_TOOLS.has(name));
	const available = new Set(parent);
	if (!agentTools) {
		return { effective: parent, dropped: [] };
	}
	const requested = agentTools.filter((name) => !CHILD_STRIPPED_TOOLS.has(name));
	const effective: string[] = [];
	const dropped: string[] = [];
	for (const name of requested) {
		if (available.has(name)) {
			if (!effective.includes(name)) effective.push(name);
		} else {
			dropped.push(name);
		}
	}
	return { requested: agentTools, effective, dropped };
}

/** A child whose effective tools cannot reach MCP runs with MCP disabled. */
export function needsNoMcp(effectiveTools: string[]): boolean {
	return !effectiveTools.some(isMcpReachTool);
}

export function resolveChildDispatch(agent: AgentConfig, defaults: DispatchDefaults): ChildDispatch {
	const model = agent.model ?? defaults.model;
	// Explicit agent thinking always wins. Thinking is inherited only when the
	// agent also inherits the parent's model, matching the example's behavior.
	const thinking = agent.thinking ?? (agent.model ? undefined : defaults.thinkingLevel);
	return { model, thinking };
}

export interface ChildArgOptions {
	agent: AgentConfig;
	task: string;
	sessionDir: string;
	sessionId: string;
	parentActiveTools: string[];
	dispatchDefaults: DispatchDefaults;
	/** Temp file holding the agent's system prompt, appended to the child prompt. */
	promptPath?: string;
	/** Resume an existing child session instead of creating a fresh one. */
	resumeSessionFile?: string;
}

export interface BuiltChildArgs {
	args: string[];
	effectiveTools: string[];
	droppedTools: string[];
	requestedTools?: string[];
	model?: string;
	thinking?: ThinkingLevel;
	usesMcp: boolean;
}

export function buildChildArgv(options: ChildArgOptions): BuiltChildArgs {
	const dispatch = resolveChildDispatch(options.agent, options.dispatchDefaults);
	const tools = effectiveChildTools(options.agent.tools, options.parentActiveTools);
	const usesMcp = !needsNoMcp(tools.effective);

	const args: string[] = ["--mode", "json", "-p"];
	if (options.resumeSessionFile) {
		args.push("--session", options.resumeSessionFile);
	} else {
		args.push("--session-id", options.sessionId);
	}
	args.push("--session-dir", options.sessionDir);
	if (dispatch.model) args.push("--model", dispatch.model);
	if (dispatch.thinking) args.push("--thinking", dispatch.thinking);
	if (tools.effective.length > 0) args.push("--tools", tools.effective.join(","));
	else args.push("--no-tools");
	if (!usesMcp) args.push("--no-mcp");
	if (options.promptPath) args.push("--append-system-prompt", options.promptPath);
	args.push(`Task: ${options.task}`);

	return {
		args,
		effectiveTools: tools.effective,
		droppedTools: tools.dropped,
		requestedTools: tools.requested,
		model: dispatch.model,
		thinking: dispatch.thinking,
		usesMcp,
	};
}

function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	const isBunVirtualScript =
		currentScript !== undefined &&
		(currentScript.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(currentScript));
	if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}
	const execName = path.basename(process.execPath).toLowerCase();
	if (!/^(node|bun)(\.exe)?$/.test(execName)) return { command: process.execPath, args };
	return { command: "pi", args };
}

export function getFinalOutput(messages: Message[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role !== "assistant") continue;
		for (const part of message.content) {
			if (part.type === "text") return part.text;
		}
	}
	return "";
}

export function isFailedResult(result: SingleResult): boolean {
	return result.status === "failed" || result.status === "aborted";
}

export function getFailureEvidence(result: SingleResult): string {
	const evidence: string[] = [];
	const seen = new Set<string>();
	const add = (label: string, value: string | undefined) => {
		const text = value?.trim();
		if (!text || seen.has(text)) return;
		seen.add(text);
		evidence.push(`${label}: ${text}`);
	};
	add("Error", result.errorMessage);
	add("Signal", result.terminationSignal);
	add("stderr", result.stderr);
	add("Assistant output", getFinalOutput(result.messages));
	return evidence.join("\n\n") || "(no output)";
}

export function getFailureSummary(result: SingleResult): string {
	return (
		result.errorMessage?.trim() ||
		(result.terminationSignal ? `Terminated by signal ${result.terminationSignal}` : "") ||
		result.stderr.trim() ||
		getFinalOutput(result.messages) ||
		"(no output)"
	);
}

export function getResultOutput(result: SingleResult): string {
	return isFailedResult(result) ? getFailureEvidence(result) : getFinalOutput(result.messages) || "(no output)";
}

export function truncateParallelOutput(output: string): string {
	const byteLength = Buffer.byteLength(output, "utf8");
	if (byteLength <= PER_TASK_OUTPUT_CAP) return output;
	let truncated = output.slice(0, PER_TASK_OUTPUT_CAP);
	while (Buffer.byteLength(truncated, "utf8") > PER_TASK_OUTPUT_CAP) {
		truncated = truncated.slice(0, -1);
	}
	return `${truncated}\n\n[Output truncated: ${byteLength - Buffer.byteLength(truncated, "utf8")} bytes omitted. Full output preserved in tool details.]`;
}

/** Remove Pi's benign fresh-session `--session-id` notice from child stderr. */
export function stripKnownSessionWarning(stderr: string): string {
	return stderr
		.split(/\r?\n/)
		.filter(
			(line) =>
				!/^Warning: No project session found with id '.*'; creating a new session with that id\.$/.test(line.trim()),
		)
		.join("\n");
}

export function truncateModelOutput(output: string): string {
	const initial = truncateHead(output);
	if (!initial.truncated) return output;
	const body = truncateHead(output, {
		maxLines: DEFAULT_MAX_LINES - 2,
		maxBytes: DEFAULT_MAX_BYTES - TRUNCATION_NOTICE_RESERVE,
	});
	const omittedBytes = initial.totalBytes - body.outputBytes;
	const notice = `[Output truncated: ${omittedBytes} bytes omitted. Full output preserved in tool details.]`;
	return body.content ? `${body.content}\n\n${notice}` : notice;
}

/** Replace `{previous}` without interpreting `$` replacement patterns in prior output. */
export function substitutePrevious(template: string, previousOutput: string): string {
	return template.replace(/\{previous\}/g, () => previousOutput);
}

export function createUnstartedResult(input: {
	agent: string;
	agentSource?: AgentSource | "unknown";
	task: string;
	step?: number;
	status: "aborted" | "failed";
	errorMessage?: string;
	sessionId?: string;
	sessionFile?: string;
	cwd?: string;
}): SingleResult {
	return {
		agent: input.agent,
		agentSource: input.agentSource ?? "unknown",
		task: input.task,
		status: input.status,
		exitCode: null,
		messages: [],
		stderr: "",
		usage: emptyTaskUsage(),
		errorMessage: input.errorMessage,
		step: input.step,
		sessionId: input.sessionId,
		sessionFile: input.sessionFile,
		cwd: input.cwd,
	};
}

async function writePromptToTempFile(agentName: string, prompt: string): Promise<{ dir: string; filePath: string }> {
	const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-subagent-"));
	const safeName = agentName.replace(/[^\w.-]+/g, "_");
	const filePath = path.join(dir, `prompt-${safeName}.md`);
	await fs.promises.writeFile(filePath, prompt, { encoding: "utf-8", mode: 0o600 });
	return { dir, filePath };
}

interface ProcessOutcome {
	code: number | null;
	signal: NodeJS.Signals | null;
	spawnError?: Error;
}

export interface RunSingleOptions {
	agent: AgentConfig;
	agentName?: string;
	task: string;
	cwd: string;
	sessionDir: string;
	sessionId: string;
	parentActiveTools: string[];
	dispatchDefaults: DispatchDefaults;
	depth?: number;
	step?: number;
	signal?: AbortSignal;
	resumeSessionFile?: string;
	onUpdate?: OnUpdateCallback;
	makeDetails: (results: SingleResult[]) => SubagentDetails;
	/** Test seam; production uses node's spawn. */
	spawnProcess?: typeof spawn;
}

export async function runSingleAgent(options: RunSingleOptions): Promise<SingleResult> {
	const agentName = options.agentName ?? options.agent.name;
	const depth = options.depth ?? parseSubagentDepth(process.env);
	const agent = options.agent;
	const dispatch = resolveChildDispatch(agent, options.dispatchDefaults);
	const tools = effectiveChildTools(agent.tools, options.parentActiveTools);

	let sessionId = options.sessionId;
	if (options.resumeSessionFile && !sessionId) {
		sessionId = (await readSessionId(options.resumeSessionFile)) ?? "";
	}

	const currentResult: SingleResult = {
		agent: agentName,
		agentSource: agent.source,
		task: options.task,
		status: "running",
		exitCode: null,
		messages: [],
		stderr: "",
		usage: emptyTaskUsage(),
		model: dispatch.model,
		step: options.step,
		sessionId: sessionId || undefined,
		sessionFile: options.resumeSessionFile,
		cwd: options.cwd,
		toolsRequested: tools.requested,
		toolsEffective: tools.effective,
		droppedTools: tools.dropped,
	};

	if (options.signal?.aborted) {
		return createUnstartedResult({
			agent: agentName,
			agentSource: agent.source,
			task: options.task,
			step: options.step,
			status: "aborted",
			errorMessage: "Subagent was aborted before starting",
			sessionId: currentResult.sessionId,
			sessionFile: options.resumeSessionFile,
			cwd: options.cwd,
		});
	}

	const emitUpdate = () => {
		options.onUpdate?.({
			content: [{ type: "text", text: getFinalOutput(currentResult.messages) || "(running...)" }],
			details: options.makeDetails([currentResult]),
		});
	};

	let tmpPromptDir: string | null = null;
	let tmpPromptPath: string | null = null;
	try {
		if (agent.systemPrompt.trim()) {
			const tmp = await writePromptToTempFile(agent.name, agent.systemPrompt);
			tmpPromptDir = tmp.dir;
			tmpPromptPath = tmp.filePath;
		}

		const built = buildChildArgv({
			agent,
			task: options.task,
			sessionDir: options.sessionDir,
			sessionId: sessionId || "",
			parentActiveTools: options.parentActiveTools,
			dispatchDefaults: options.dispatchDefaults,
			promptPath: tmpPromptPath ?? undefined,
			resumeSessionFile: options.resumeSessionFile,
		});
		currentResult.toolsRequested = built.requestedTools;
		currentResult.toolsEffective = built.effectiveTools;
		currentResult.droppedTools = built.droppedTools;
		currentResult.model = built.model;

		const startedAt = Date.now();
		currentResult.startedAt = startedAt;
		emitUpdate();

		let wasAborted = false;
		const outcome = await new Promise<ProcessOutcome>((resolve) => {
			const invocation = getPiInvocation(built.args);
			let settled = false;
			let exited = false;
			let closed = false;
			let killTimer: ReturnType<typeof setTimeout> | undefined;
			let buffer = "";

			const processLine = (line: string) => {
				if (!line.trim()) return;
				let event: JsonAgentSessionEvent;
				try {
					event = JSON.parse(line) as JsonAgentSessionEvent;
				} catch {
					return;
				}
				if ((event as { type?: string }).type !== "message_end") return;
				const eventMessage = (event as { message?: Message }).message;
				if (
					!eventMessage ||
					(eventMessage.role !== "user" &&
						eventMessage.role !== "assistant" &&
						eventMessage.role !== "toolResult")
				) {
					return;
				}
				const message = eventMessage as Message;
				// A resumed child may replay history; never count old messages twice.
				if (!isNewMessage(message, startedAt)) return;
				currentResult.messages.push(message);
				if (message.role === "assistant") {
					currentResult.usage = taskUsageFromMessages(currentResult.messages, startedAt);
					currentResult.model = message.model;
					currentResult.provider = message.provider;
					currentResult.thinkingLevel = message.thinkingLevel;
					currentResult.stopReason = message.stopReason;
					currentResult.errorMessage = message.errorMessage;
				}
				emitUpdate();
			};

			let proc: ReturnType<typeof spawn>;
			const finish = (result: ProcessOutcome) => {
				if (settled) return;
				settled = true;
				closed = true;
				if (killTimer) clearTimeout(killTimer);
				if (options.signal) options.signal.removeEventListener("abort", abortProcess);
				resolve(result);
			};
			const abortProcess = () => {
				if (closed || exited || proc.exitCode !== null || proc.signalCode !== null) return;
				if (!proc.kill("SIGTERM")) return;
				wasAborted = true;
				killTimer = setTimeout(() => {
					if (!closed && !exited) proc.kill("SIGKILL");
				}, KILL_GRACE_MS);
			};

			try {
				proc = (options.spawnProcess ?? spawn)(invocation.command, invocation.args, {
					cwd: options.cwd,
					shell: false,
					stdio: ["ignore", "pipe", "pipe"],
					env: childEnv(process.env, depth),
				});
			} catch (error) {
				finish({
					code: null,
					signal: null,
					spawnError: error instanceof Error ? error : new Error(String(error)),
				});
				return;
			}

			proc.stdout?.on("data", (data) => {
				const lines = data.toString().split("\n");
				lines[0] = buffer + lines[0];
				buffer = lines.pop() || "";
				for (const line of lines) processLine(line);
			});
			proc.stderr?.on("data", (data) => {
				currentResult.stderr += data.toString();
			});
			proc.on("exit", () => {
				exited = true;
			});
			proc.on("close", (code, terminationSignal) => {
				if (buffer.trim()) processLine(buffer);
				finish({ code, signal: terminationSignal });
			});
			proc.on("error", (error) => {
				finish({ code: null, signal: null, spawnError: error });
			});

			if (options.signal) {
				if (options.signal.aborted) abortProcess();
				else options.signal.addEventListener("abort", abortProcess, { once: true });
			}
		});

		currentResult.exitCode = outcome.code;
		currentResult.terminationSignal = outcome.signal ?? undefined;
		currentResult.stderr = stripKnownSessionWarning(currentResult.stderr);

		if (wasAborted) {
			currentResult.status = "aborted";
			currentResult.errorMessage ||= "Subagent was aborted";
		} else if (outcome.spawnError) {
			currentResult.status = "failed";
			currentResult.errorMessage = `Failed to spawn subagent: ${outcome.spawnError.message}`;
		} else if (outcome.signal) {
			currentResult.status = "failed";
			currentResult.errorMessage ||= `Subagent terminated by signal ${outcome.signal}`;
		} else if (outcome.code !== 0) {
			currentResult.status = "failed";
			currentResult.errorMessage ||= `Subagent exited with code ${outcome.code}`;
		} else if (currentResult.stopReason === "aborted") {
			currentResult.status = "aborted";
		} else if (currentResult.stopReason === "error") {
			currentResult.status = "failed";
		} else {
			currentResult.status = "completed";
		}

		currentResult.usage = taskUsageFromMessages(currentResult.messages, startedAt);

		if (!options.resumeSessionFile && sessionId) {
			const file = await findSessionFile(options.sessionDir, sessionId);
			if (file) currentResult.sessionFile = file;
		} else if (options.resumeSessionFile) {
			currentResult.sessionFile = options.resumeSessionFile;
		}
		return currentResult;
	} finally {
		if (tmpPromptDir) {
			await fs.promises.rm(tmpPromptDir, { recursive: true, force: true }).catch(() => undefined);
		}
	}
}
