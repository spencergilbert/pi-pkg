/**
 * Stub Pi harness for the loop extension.
 *
 * A real session is the only place the loop's event wiring runs, and it is
 * slow, interactive, and hard to assert against. This harness registers the
 * extension against a fake `ExtensionAPI`, keeps the branch entries the way
 * Pi would, and lets a test emit the events the controller listens to
 * (`agent_start`, `agent_before_settle`, `agent_settled`, ...) without a model.
 *
 * Entries returned from `agent_before_settle` are appended to the branch, as
 * Pi does after the handler resolves, so a following `session_start` or
 * `session_tree` reconstructs the same state. Commands, tools, notifications,
 * status lines, and sent messages are all recorded for assertions.
 *
 * Test-only module: `test/*.test.ts` is the suite, so this file never runs as
 * a test and is excluded from the npm tarball.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import loopExtension from "../extensions/loop/index.ts";

export const LOOP_TOOLS = ["get_loop", "report_loop", "loop_propose_criteria"] as const;

export type AgentOutcome = "completed" | "aborted" | "error";

export interface FakeTool {
	name: string;
	description?: string;
	promptSnippet?: string;
	promptGuidelines?: string[];
	defaultActive?: boolean;
	parameters?: unknown;
	execute: (
		toolCallId: string,
		params: any,
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		ctx: FakeContext,
	) => Promise<{ content: Array<{ type: "text"; text: string }>; details: any }>;
}

export interface FakeContext {
	cwd: string;
	hasUI: boolean;
	isIdle(): boolean;
	abort(): void;
	ui: {
		notify(message: string, level?: string): void;
		select(title: string, options: string[]): Promise<string | undefined>;
		confirm(title: string, body: string): Promise<boolean>;
		editor(title: string, text: string): Promise<string | undefined>;
		setStatus(id: string, text: string | undefined): void;
		theme: { fg(color: string, text: string): string; bold(text: string): string };
	};
	sessionManager: { getBranch(): unknown[]; getSessionId(): string };
}

export type Handler = (event: any, ctx: FakeContext) => Promise<unknown>;

export interface SettleResult {
	entries: unknown[];
	continue?: boolean;
}

export interface HarnessOptions {
	hasUI?: boolean;
	/** Answer for `ui.confirm`, or a function called per prompt. */
	confirm?: boolean | ((title: string, body: string) => boolean);
	/** Value returned by `ui.editor`; a function is called per invocation. */
	editor?:
		| string
		| undefined
		| ((title: string, text: string) => string | undefined | Promise<string | undefined>);
	/** Choice returned by `ui.select`; a function is called per invocation. */
	select?: string | undefined | ((title: string, options: string[]) => string | undefined);
	/** Working directory; a fresh temporary one by default. */
	cwd?: string;
}

export interface SentMessage {
	message: any;
	options: any;
}

export interface Harness {
	cwd: string;
	/** Branch entries, as `sessionManager.getBranch()` would return them. */
	entries: unknown[];
	tools: Map<string, FakeTool>;
	notifications: Array<{ message: string; level?: string }>;
	messages: SentMessage[];
	/** Selector prompts shown by the extension, in order. */
	dialogs: Array<{ title: string; options: string[] }>;
	tool(name: string): FakeTool | undefined;
	getStatus(id: string): string | undefined;
	getActiveTools(): string[];
	setActiveTools(names: string[]): void;
	setIdle(value: boolean): void;
	readonly aborts: number;
	/** Invoke an event handler; entries it returns are appended to the branch. */
	run(event: string, payload?: unknown): Promise<any>;
	/** `agent_start`: the model's run begins. */
	startRun(): Promise<void>;
	/** `agent_before_settle` with the harness's context shape. */
	settle(options?: { outcome?: AgentOutcome; pendingMessages?: number; entries?: unknown[] }): Promise<SettleResult>;
	/** `agent_settled`: the run finished (or was aborted) for good. */
	endRun(options?: { aborted?: boolean }): Promise<void>;
	/** `session_start`/`session_tree`: rebuild from the branch. */
	reload(event?: "session_start" | "session_tree"): Promise<void>;
	/** Newest continuation entry injected at a settle, if any. */
	lastContinuation(): any;
	/** Custom loop entries on the branch. */
	loopEntries(): any[];
	command(args: string): Promise<void>;
	call(name: string, params?: object): Promise<{ content: Array<{ type: "text"; text: string }>; details: any }>;
	snapshot(): Promise<any>;
	cleanup(): void;
}

export function harness(options: HarnessOptions = {}): Harness {
	const cwd = options.cwd ?? mkdtempSync(join(tmpdir(), "loop-harness-"));
	const tools = new Map<string, FakeTool>();
	const handlers = new Map<string, Handler>();
	const commands = new Map<string, { handler: (args: string, ctx: FakeContext) => Promise<void> }>();
	const entries: unknown[] = [];
	const notifications: Array<{ message: string; level?: string }> = [];
	const messages: SentMessage[] = [];
	const dialogs: Array<{ title: string; options: string[] }> = [];
	const statuses = new Map<string, string | undefined>();
	let active: string[] = [];
	let idle = true;
	let aborts = 0;

	const confirmAnswer = options.confirm ?? true;
	const editorAnswer = options.editor;
	const selectAnswer = options.select;

	const pi = {
		registerTool(definition: FakeTool) {
			tools.set(definition.name, definition);
			if (definition.defaultActive !== false) active.push(definition.name);
		},
		registerCommand(name: string, definition: { handler: (args: string, ctx: FakeContext) => Promise<void> }) {
			commands.set(name, definition);
		},
		appendEntry(customType: string, data: unknown) {
			entries.push({ type: "custom", customType, data });
		},
		sendMessage(message: unknown, sendOptions: unknown) {
			messages.push({ message, options: sendOptions });
		},
		on(event: string, handler: Handler) {
			handlers.set(event, handler);
		},
		getActiveTools: () => [...active],
		setActiveTools(names: string[]) {
			active = [...names];
		},
	};

	const ctx: FakeContext = {
		cwd,
		hasUI: options.hasUI ?? false,
		isIdle: () => idle,
		abort() {
			aborts += 1;
		},
		ui: {
			notify(message: string, level?: string) {
				notifications.push({ message, level });
			},
			async select(title: string, selectOptions: string[]) {
				dialogs.push({ title, options: [...selectOptions] });
				return typeof selectAnswer === "function" ? selectAnswer(title, selectOptions) : selectAnswer;
			},
			async confirm(title: string, body: string) {
				return typeof confirmAnswer === "function" ? confirmAnswer(title, body) : confirmAnswer;
			},
			async editor(title: string, text: string) {
				return typeof editorAnswer === "function" ? editorAnswer(title, text) : editorAnswer;
			},
			setStatus(id: string, text: string | undefined) {
				statuses.set(id, text);
			},
			theme: {
				fg: (_color: string, text: string) => text,
				bold: (text: string) => text,
			},
		},
		sessionManager: { getBranch: () => entries, getSessionId: () => "test-session" },
	};

	loopExtension(pi as unknown as ExtensionAPI);

	async function run(event: string, payload: unknown = {}): Promise<any> {
		const handler = handlers.get(event);
		assert.ok(handler, `handler for ${event}`);
		const result = await handler(payload, ctx);
		if (result && typeof result === "object") {
			const returned = result as { entries?: unknown[] };
			if (Array.isArray(returned.entries)) {
				for (const entry of returned.entries) entries.push(entry);
			}
		}
		return result;
	}

	async function settle(
		settleOptions: { outcome?: AgentOutcome; pendingMessages?: number; entries?: unknown[] } = {},
	): Promise<SettleResult> {
		const pendingMessages = settleOptions.pendingMessages ?? 0;
		return run("agent_before_settle", {
			outcome: settleOptions.outcome ?? "completed",
			context: { pendingMessages: Array.from({ length: pendingMessages }, () => ({ role: "user" })) },
			entries: settleOptions.entries ?? [],
		});
	}

	async function command(args: string): Promise<void> {
		const definition = commands.get("loop");
		assert.ok(definition, "loop command");
		await definition.handler(args, ctx);
	}

	async function call(name: string, params: object = {}) {
		const tool = tools.get(name);
		assert.ok(tool, `tool ${name}`);
		return tool.execute("call", params, undefined, undefined, ctx);
	}

	function loopEntries(): any[] {
		return entries.filter((entry) => (entry as { customType?: string }).customType === "loop") as any[];
	}

	return {
		cwd,
		entries,
		tools,
		notifications,
		messages,
		dialogs,
		tool: (name: string) => tools.get(name),
		getStatus: (id: string) => statuses.get(id),
		getActiveTools: () => [...active],
		setActiveTools(names: string[]) {
			active = [...names];
		},
		setIdle(value: boolean) {
			idle = value;
		},
		get aborts() {
			return aborts;
		},
		run,
		async startRun() {
			await run("agent_start");
		},
		settle,
		async endRun(endOptions: { aborted?: boolean } = {}) {
			await run("agent_settled", { aborted: endOptions.aborted ?? false });
		},
		async reload(event: "session_start" | "session_tree" = "session_start") {
			await run(event);
		},
		lastContinuation() {
			return [...entries].reverse().find((entry) => (entry as any).customType === "loop-continuation");
		},
		loopEntries,
		command,
		call,
		async snapshot() {
			const result = await call("get_loop");
			return result.details.loop;
		},
		cleanup() {
			rmSync(cwd, { recursive: true, force: true });
		},
	};
}
