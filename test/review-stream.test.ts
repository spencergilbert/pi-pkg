import assert from "node:assert/strict";
import test from "node:test";

import { readFileSync } from "node:fs";

import {
	formatElapsed,
	initialProgress,
	parseRecord,
	progressFrom,
	reduceStream,
	splitRecords,
	statusLine,
	usageLine,
} from "../extensions/review/stream.ts";

/** The shape of a real `pi --mode json` run, trimmed to the fields we read. */
const RECORDED = [
	'{"type":"session","version":3,"id":"s1"}',
	'{"type":"agent_start"}',
	'{"type":"turn_start"}',
	'{"type":"message_start","message":{"role":"user","content":"review"}}',
	'{"type":"message_end","message":{"role":"user","content":"review"}}',
	'{"type":"message_start","message":{"role":"assistant","content":[]}}',
	'{"type":"message_update","usage":{"totalTokens":1500},"assistantMessageEvent":{"type":"toolcall_start","contentIndex":0,"id":"c1","toolName":"grep"}}',
	'{"type":"tool_execution_start","toolCallId":"c1","toolName":"grep","args":{"pattern":"auth"}}',
	'{"type":"tool_execution_end","toolCallId":"c1","toolName":"grep","result":{"content":[]},"isError":false,"durationMs":12}',
	'{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"## Findings\\n\\n**P1** `run.ts:12` — off by one."}],"stopReason":"stop","usage":{"totalTokens":1500}}}',
	'{"type":"turn_end","message":{"role":"assistant"},"toolResults":[]}',
	'{"type":"agent_end","messages":[]}',
	'{"type":"agent_settled","aborted":false}',
];

test("records split on LF only, keeping the unterminated remainder", () => {
	const { records, rest } = splitRecords(`{"a":1}\r\n{"b":"x\u2028y"}\n{"c":3`);
	assert.deepEqual(records, ['{"a":1}', '{"b":"x\u2028y"}']);
	assert.equal(rest, '{"c":3');
});

test("blank lines and torn records are skipped, not fatal", () => {
	const progress = reduceStream(["", "not json", '{"type":"turn_end"}']);
	assert.equal(progress.turns, 1);
	assert.equal(parseRecord("[1,2]")?.length, 2);
	assert.equal(parseRecord("null"), null);
});

test("a recorded run yields findings, usage, and a footer trail", () => {
	const progress = reduceStream(RECORDED);
	assert.ok(progress.findings?.startsWith("## Findings"), progress.findings ?? "no findings");
	assert.equal(progress.stopReason, "stop");
	assert.equal(progress.tokens, 1500);
	assert.equal(progress.toolCalls, 1);
	assert.equal(progress.lastTool, "grep");
	assert.equal(progress.lastTarget, "auth");
	assert.equal(progress.turns, 1);
	assert.equal(progress.aborted, false);
});

test("tool calls are counted on completion, and a missing target is allowed", () => {
	let progress = initialProgress();
	progress = progressFrom(progress, { type: "tool_execution_start", toolName: "read", args: { path: "a.ts" } });
	assert.equal(progress.toolCalls, 0);
	progress = progressFrom(progress, { type: "tool_execution_end", toolName: "read", args: { path: "a.ts" } });
	assert.equal(progress.toolCalls, 1);
	progress = progressFrom(progress, { type: "tool_execution_end", toolName: "ls", args: {} });
	assert.equal(progress.toolCalls, 2);
	assert.equal(progress.lastTool, "ls");
	assert.equal(progress.lastTarget, "a.ts", "the last known target stands in");
});

test("long targets and multi-line commands are trimmed to one short line", () => {
	const long = "a".repeat(80);
	const progress = progressFrom(initialProgress(), {
		type: "tool_execution_start",
		toolName: "read",
		args: { path: long },
	});
	assert.ok((progress.lastTarget?.length ?? 0) <= 24);
	assert.ok(progress.lastTarget?.endsWith("…"));

	const command = progressFrom(initialProgress(), {
		type: "tool_execution_start",
		toolName: "bash",
		args: { command: "ls\nrm -rf /" },
	});
	assert.equal(command.lastTarget, "ls");
});

test("usage only ever grows, and non-assistant messages are not findings", () => {
	let progress = progressFrom(initialProgress(), { type: "message_update", usage: { totalTokens: 900 } });
	progress = progressFrom(progress, { type: "message_update", usage: { totalTokens: 0 } });
	assert.equal(progress.tokens, 900);
	progress = progressFrom(progress, {
		type: "message_end",
		message: { role: "user", content: [{ type: "text", text: "the prompt" }] },
	});
	assert.equal(progress.findings, undefined);
});

test("a failed retry records the final error; a successful one does not", () => {
	const failed = progressFrom(initialProgress(), {
		type: "auto_retry_end",
		success: false,
		finalError: "529 overloaded",
	});
	assert.equal(failed.error, "529 overloaded");
	const ok = progressFrom(initialProgress(), { type: "auto_retry_end", success: true });
	assert.equal(ok.error, undefined);
});

test("cancellation is visible in the stream", () => {
	const progress = reduceStream(['{"type":"agent_settled","aborted":true}']);
	assert.equal(progress.aborted, true);
});

test("the footer line stays one short line", () => {
	assert.equal(formatElapsed(42_400), "42s");
	assert.equal(formatElapsed(72_000), "1m12s");
	assert.equal(formatElapsed(3_600_000), "60m0s");

	assert.equal(statusLine(initialProgress(), 5_000), "review: 5s");
	const busy = {
		...initialProgress(),
		toolCalls: 3,
		lastTool: "grep",
		lastTarget: "auth",
		tokens: 2_400,
	};
	assert.equal(statusLine(busy, 42_000), "review: grep auth · 3 tools · 2.4k tok · 42s");
	assert.equal(statusLine({ ...busy, toolCalls: 1 }, 1_000), "review: grep auth · 1 tool · 2.4k tok · 1s");
});

test("a usage entry is one JSONL line", () => {
	const line = usageLine({
		at: 1_700_000_000_000,
		baseline: "main",
		model: "anthropic/claude-sonnet-4",
		thinking: "high",
		durationMs: 660_000,
		toolCalls: 12,
		turns: 3,
		tokens: 3_200,
		outcome: "ok",
		exitCode: 0,
		findingsChars: 1_800,
		session: "/state/review/2026-01-01.jsonl",
	});
	assert.equal(line.split("\n").length, 2);
	assert.equal(JSON.parse(line).outcome, "ok");
});

/** Recorded from a real `pi -p --mode json --tools read` run, not hand-written. */
const REAL = readFileSync(new URL("./fixtures/review-stream.jsonl", import.meta.url), "utf8");

test("a recorded child stream reduces to findings, usage, and a tool trail", () => {
	const progress = reduceStream(splitRecords(REAL).records);
	assert.equal(progress.findings, "0.4.0");
	assert.equal(progress.stopReason, "stop");
	assert.equal(progress.aborted, false);
	assert.ok(progress.tokens > 0);
	assert.equal(progress.toolCalls, 1);
	assert.equal(progress.lastTool, "read");
	// Absolute paths are trimmed to one short footer line; the point is that a
	// target exists at all, which the end record could never supply.
	assert.ok(progress.lastTarget, "a target was captured");
	assert.ok((progress.lastTarget?.length ?? 0) <= 24);
});

test("the end record does not move the target, because it carries no args", () => {
	const start = { type: "tool_execution_start", toolName: "read", args: { path: "a.ts" } };
	const end = { type: "tool_execution_end", toolName: "read", durationMs: 3 };
	const progress = progressFrom(progressFrom(initialProgress(), start), end);
	assert.equal(progress.lastTarget, "a.ts");
	assert.equal(progress.toolCalls, 1);
});

test("an errored message clears earlier narration", () => {
	let progress = progressFrom(initialProgress(), {
		type: "message_end",
		message: { role: "assistant", content: [{ type: "text", text: "I'll read the diff now…" }], stopReason: "stop" },
	});
	assert.match(progress.findings ?? "", /read the diff/);
	progress = progressFrom(progress, {
		type: "message_end",
		message: { role: "assistant", content: [], stopReason: "error" },
	});
	assert.equal(progress.findings, undefined);
	assert.equal(progress.stopReason, "error");
});
