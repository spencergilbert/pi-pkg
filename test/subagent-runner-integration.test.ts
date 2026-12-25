import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test, { after } from "node:test";

import { parseAgentFile } from "../extensions/subagent/agents.ts";
import { runSingleAgent } from "../extensions/subagent/runner.ts";
import { ensureSessionDir } from "../extensions/subagent/sessions.ts";
import { recordResultUsage, type UsageRecord } from "../extensions/subagent/usage.ts";

const temporary: string[] = [];

after(() => {
	for (const dir of temporary) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-subagent-integration-"));
	temporary.push(dir);
	return dir;
}

function explorer() {
	const file = join(import.meta.dirname, "..", "extensions", "subagent", "agents", "explorer.md");
	const agent = parseAgentFile(readFileSync(file, "utf-8"), "bundled", file);
	assert.ok(agent);
	return agent;
}

function flagValue(args: string[], flag: string): string | undefined {
	const index = args.indexOf(flag);
	return index >= 0 ? args[index + 1] : undefined;
}

function tokenUsage(input: number, output: number, cost: number) {
	return {
		input,
		output,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input + output,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
	};
}

function messageEvent(role: "user" | "assistant", timestamp: number, text: string) {
	if (role === "user") {
		return { type: "message_end", message: { role: "user", content: text, timestamp } };
	}
	return {
		type: "message_end",
		message: {
			role: "assistant",
			content: [{ type: "text", text }],
			api: "openai-completions",
			provider: "deepseek",
			model: "deepseek-flash",
			usage: tokenUsage(80, 20, 0.01),
			thinkingLevel: "low",
			stopReason: "stop",
			timestamp,
		},
	};
}

interface SpawnCapture {
	command: string;
	args: string[];
	options: { cwd: string; env: NodeJS.ProcessEnv };
}

function fakeSpawn(
	handler: (
		capture: SpawnCapture,
		emit: (event: unknown) => void,
		finish: (code?: number) => void,
		writeStderr: (text: string) => void,
	) => void,
) {
	const captures: SpawnCapture[] = [];
	const spawnProcess = ((command: string, args: string[], options: any) => {
		const capture: SpawnCapture = { command, args, options };
		captures.push(capture);
		const proc: any = new EventEmitter();
		proc.stdout = new PassThrough();
		proc.stderr = new PassThrough();
		proc.exitCode = null;
		proc.signalCode = null;
		proc.kill = () => true;
		const emit = (event: unknown) => proc.stdout.write(`${JSON.stringify(event)}\n`);
		const finish = (code = 0) => {
			if (proc.exitCode !== null) return;
			proc.exitCode = code;
			setImmediate(() => {
				proc.emit("exit", code, null);
				proc.emit("close", code, null);
			});
		};
		setImmediate(() => handler(capture, emit, finish, (text) => proc.stderr.write(text)));
		return proc;
	}) as unknown as typeof import("node:child_process").spawn;
	return { spawnProcess, captures };
}

test("runSingleAgent records a delegated run, session file, session id, usage, and args", async () => {
	const root = tempDir();
	const sessionDir = await ensureSessionDir(join(root, "custom-sessions"));
	const { spawnProcess, captures } = fakeSpawn((capture, emit, finish, writeStderr) => {
		const sessionId = flagValue(capture.args, "--session-id");
		assert.ok(sessionId);
		const file = join(sessionDir, `2026-01-01T00-00-00Z_${sessionId}.jsonl`);
		writeFileSync(file, `${JSON.stringify({ type: "session", version: 3, id: sessionId, cwd: capture.options.cwd })}\n`);
		const now = Date.now();
		writeStderr(`Warning: No project session found with id '${sessionId}'; creating a new session with that id.\n`);
		emit({ type: "session", version: 3, id: sessionId });
		emit(messageEvent("user", now + 1, "task"));
		emit(messageEvent("assistant", now + 2, "delegated answer"));
		finish(0);
	});

	const result = await runSingleAgent({
		agent: explorer(),
		task: "answer",
		cwd: root,
		sessionDir,
		sessionId: "subagent-fresh",
		parentActiveTools: ["read", "grep", "find", "ls", "index", "bash", "subagent"],
		dispatchDefaults: { model: "parent/model", thinkingLevel: "medium" },
		depth: 0,
		spawnProcess,
		makeDetails: (results) => ({ mode: "single", results, isError: false }),
	});

	assert.equal(captures.length, 1);
	const args = captures[0].args;
	assert.equal(flagValue(args, "--session-id"), "subagent-fresh");
	assert.equal(flagValue(args, "--session-dir"), sessionDir);
	assert.equal(flagValue(args, "--model"), "deepseek/deepseek-flash");
	assert.equal(flagValue(args, "--thinking"), "low");
	assert.equal(flagValue(args, "--tools"), "read,grep,find,ls,index");
	assert.ok(args.includes("--no-mcp"));
	assert.equal(captures[0].options.env.PI_SUBAGENT_DEPTH, "1");
	assert.equal(captures[0].options.env.PI_SESSION_ID, undefined);

	assert.equal(result.status, "completed");
	assert.equal(result.stderr, "");
	assert.equal(result.agentSource, "bundled");
	assert.equal(result.sessionId, "subagent-fresh");
	assert.ok(result.sessionFile);
	assert.equal(existsSync(result.sessionFile), true);
	assert.ok(result.sessionFile?.endsWith("_subagent-fresh.jsonl"));
	assert.equal(result.model, "deepseek-flash");
	assert.equal(result.thinkingLevel, "low");
	assert.deepEqual(result.toolsEffective, ["read", "grep", "find", "ls", "index"]);
	assert.equal(result.messages.length, 2);
	assert.equal(result.usage.turns, 1);
	assert.equal(result.usage.input, 80);
	assert.equal(result.usage.output, 20);
	assert.equal(result.usage.cost, 0.01);

	const appended: UsageRecord[] = [];
	recordResultUsage({ appendUsage: (record) => appended.push(record) }, result);
	assert.equal(appended.length, 1);
	assert.equal(appended[0].kind, "subagent");
	assert.equal(appended[0].provider, "deepseek");
	assert.equal(appended[0].model, "deepseek-flash");
	assert.equal(appended[0].note, "explorer");
	assert.equal(appended[0].usage.input, 80);
});

test("runSingleAgent resumes a session without replaying old messages or usage", async () => {
	const root = tempDir();
	const sessionDir = await ensureSessionDir(join(root, "custom-sessions"));
	const sessionFile = join(sessionDir, "2026-01-01T00-00-00Z_subagent-old.jsonl");
	writeFileSync(
		sessionFile,
		`${JSON.stringify({ type: "session", version: 3, id: "subagent-old", cwd: root })}\n` +
			`${JSON.stringify(messageEvent("assistant", 100, "old answer"))}\n`,
	);
	const before = readFileSync(sessionFile, "utf-8");

	const { spawnProcess, captures } = fakeSpawn((capture, emit, finish) => {
		const now = Date.now();
		// Simulate replay of old history plus the new turn.
		emit(messageEvent("user", 100, "old task"));
		emit(messageEvent("assistant", 200, "old answer"));
		emit(messageEvent("user", now + 1, "follow-up"));
		emit(messageEvent("assistant", now + 2, "new answer"));
		finish(0);
	});

	const result = await runSingleAgent({
		agent: explorer(),
		task: "follow-up",
		cwd: root,
		sessionDir,
		sessionId: "",
		parentActiveTools: ["read", "grep", "find", "ls", "index"],
		dispatchDefaults: {},
		depth: 0,
		resumeSessionFile: sessionFile,
		spawnProcess,
		makeDetails: (results) => ({ mode: "single", results, isError: false }),
	});

	assert.equal(captures.length, 1);
	const args = captures[0].args;
	assert.equal(flagValue(args, "--session"), sessionFile);
	assert.equal(args.includes("--session-id"), false);
	assert.equal(flagValue(args, "--session-dir"), sessionDir);
	assert.equal(flagValue(args, "--tools"), "read,grep,find,ls,index");
	assert.ok(args.includes("--no-mcp"));

	assert.equal(result.status, "completed");
	assert.equal(result.sessionId, "subagent-old");
	assert.equal(result.sessionFile, sessionFile);
	assert.equal(readFileSync(sessionFile, "utf-8"), before);
	assert.deepEqual(result.messages.map((message) => message.role), ["user", "assistant"]);
	assert.equal(result.usage.turns, 1);
	assert.equal(result.usage.input, 80);
	assert.equal(result.usage.output, 20);

	const appended: UsageRecord[] = [];
	recordResultUsage({ appendUsage: (record) => appended.push(record) }, result);
	assert.equal(appended.length, 1);
	assert.equal(appended[0].usage.input, 80);
	assert.equal(appended[0].note, "explorer");
});
