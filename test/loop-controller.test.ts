import assert from "node:assert/strict";
import test from "node:test";

import {
	applyCheckResults,
	continuationPrompt,
	filterLoopContext,
	progressSignature,
	loopPromptSection,
	LOOP_CONTINUATION_MESSAGE_TYPE,
	LOOP_PLAN_MESSAGE_TYPE,
	planSettle,
} from "../extensions/loop/controller.ts";
import {
	createLoop,
	LOOP_UI_MESSAGE_TYPE,
	type LoopCheckResult,
	type LoopCriterion,
	type LoopState,
} from "../extensions/loop/state.ts";

const NOW = 1_700_000_000_000;

function checkResult(digest: string, exitCode = 1): LoopCheckResult {
	return { at: NOW, exitCode, digest, tail: `tail ${digest}`, identicalFailures: 1 };
}

function activeLoop(): LoopState {
	return createLoop("make the suite green", { checks: ["npm test"], maxTurns: 5, now: NOW });
}

function withCheck(loop: LoopState, result: LoopCheckResult): LoopCriterion[] {
	return loop.criteria.map((criterion) =>
		criterion.kind === "check" ? { ...criterion, lastCheck: result, evidence: `exit ${result.exitCode}` } : criterion,
	);
}

test("planSettle continues a completed run and counts the turn", () => {
	const loop = activeLoop();
	const plan = planSettle(loop, { outcome: "completed", pendingMessages: 0, toolCalls: 0, now: NOW + 1 });
	assert.equal(plan.state.status, "active");
	assert.equal(plan.state.turn, 1);
	assert.equal(plan.state.continuationCount, 1);
	assert.equal(plan.state.progress.idleTurns, 1);
	assert.equal(plan.continuation, true);
	assert.equal(plan.delta.turn, 1);
	assert.equal(plan.delta.continuationCount, 1);
});

test("planSettle resets idle turns when a check result changes", () => {
	const loop = activeLoop();
	loop.criteria = withCheck(loop, checkResult("aaa"));
	loop.progress = { ...loop.progress, idleTurns: 2 };
	const baseline: LoopState = {
		...loop,
		criteria: withCheck(loop, checkResult("aaa")),
		progress: { ...loop.progress, idleTurns: 2 },
	};
	const after = withCheck(loop, checkResult("bbb"));
	const plan = planSettle(loop, {
		outcome: "completed",
		pendingMessages: 0,
		baseline,
		criteria: after,
		toolCalls: 0,
		now: NOW + 1,
	});
	assert.equal(plan.state.progress.idleTurns, 0);
	assert.equal(plan.state.status, "active");
	assert.equal(plan.continuation, true);
});

test("planSettle stops after three idle turns", () => {
	const loop = activeLoop();
	loop.progress = { ...loop.progress, idleTurns: 2 };
	const plan = planSettle(loop, {
		outcome: "completed",
		pendingMessages: 0,
		baseline: loop,
		criteria: loop.criteria,
		toolCalls: 0,
		now: NOW + 1,
	});
	assert.equal(plan.state.status, "stopped");
	assert.equal(plan.state.stopReason, "no_progress");
	assert.match(plan.state.stopDetail ?? "", /3 turns without progress/);
	assert.equal(plan.continuation, false);
});

test("planSettle stops at the turn cap even when the turn progressed", () => {
	const loop = createLoop("ship it", { checks: ["npm test"], maxTurns: 2, now: NOW });
	loop.turn = 1;
	loop.criteria = withCheck(loop, checkResult("aaa"));
	const baseline = loop;
	const plan = planSettle(loop, {
		outcome: "completed",
		pendingMessages: 0,
		baseline,
		criteria: withCheck(loop, checkResult("bbb")),
		toolCalls: 3,
		now: NOW + 1,
	});
	assert.equal(plan.state.status, "stopped");
	assert.equal(plan.state.stopReason, "turn_cap");
	assert.equal(plan.state.turn, 2);
	assert.equal(plan.continuation, false);
});

test("planSettle reaches review when every criterion is done", () => {
	const loop = activeLoop();
	const criteria = withCheck(loop, checkResult("ok", 0)).map((criterion) => ({ ...criterion, met: true }));
	const plan = planSettle(loop, {
		outcome: "completed",
		pendingMessages: 0,
		baseline: loop,
		criteria,
		toolCalls: 1,
		now: NOW + 1,
	});
	assert.equal(plan.state.status, "ready_for_review");
	assert.equal(plan.continuation, false);
	assert.equal(plan.notice?.level, "info");
});

test("planSettle honours a repeated-failure transition", () => {
	const loop = activeLoop();
	const plan = planSettle(loop, {
		outcome: "completed",
		pendingMessages: 0,
		toolCalls: 1,
		now: NOW + 1,
		transition: { status: "stopped", stopReason: "repeated_failure", stopDetail: "npm test failed identically 3 times" },
	});
	assert.equal(plan.state.status, "stopped");
	assert.equal(plan.state.stopReason, "repeated_failure");
	assert.equal(plan.continuation, false);
});

test("planSettle pauses on abort, error, and a queued follow-up", () => {
	const loop = activeLoop();
	for (const [outcome, pending, reason] of [
		["aborted", 0, "aborted"],
		["error", 0, "error"],
		["completed", 1, "follow_up"],
	] as const) {
		const plan = planSettle(loop, { outcome, pendingMessages: pending, toolCalls: 2, now: NOW + 1 });
		assert.equal(plan.state.status, "paused", outcome);
		assert.equal(plan.state.stopReason, reason, outcome);
		assert.equal(plan.continuation, false, outcome);
	}
});

test("continuationPrompt carries the request, criteria, and failing tail", () => {
	const loop = activeLoop();
	loop.criteria = withCheck(loop, { ...checkResult("digest"), tail: "line one\nline two" });
	const prompt = continuationPrompt(loop);
	assert.match(prompt, /<untrusted_loop_request>/);
	assert.match(prompt, /make the suite green/);
	assert.match(prompt, /npm test \(exit 1\):/);
	assert.match(prompt, /line one\nline two/);
	assert.match(prompt, /Only checks and the user mark criteria met/);
	// Roughly ten static lines, plus the criterion list and check tails.
	assert.ok(prompt.split("\n").length <= 20, prompt);
});

test("system prompt section ignores turn and results but follows the contract", () => {
	const loop = activeLoop();
	const first = loopPromptSection(loop);
	assert.ok(first);
	const progressed: LoopState = {
		...loop,
		turn: 9,
		criteria: withCheck(loop, checkResult("changed", 0)),
		progress: { ...loop.progress, summary: "halfway", idleTurns: 0 },
	};
	assert.equal(loopPromptSection(progressed), first);
	assert.match(first ?? "", /Loop "make-the-suite-green" is in progress/);
	assert.match(first ?? "", /check: npm test/);
	const changed = { ...loop, request: "make everything green" };
	assert.notEqual(loopPromptSection(changed), first);
	assert.equal(loopPromptSection({ ...loop, status: "approved" }), null);
});

test("progressSignature ignores check timing and evidence", () => {
	const loop = activeLoop();
	const a = { ...loop, criteria: withCheck(loop, { ...checkResult("same"), durationMs: 1, at: 1 }) };
	const b = { ...loop, criteria: withCheck(loop, { ...checkResult("same"), durationMs: 900, at: 999 }) };
	assert.equal(progressSignature(a), progressSignature(b));
	const c = { ...loop, criteria: withCheck(loop, checkResult("different")) };
	assert.notEqual(progressSignature(a), progressSignature(c));
});

test("context filter keeps only the newest continuation for the current loop", () => {
	const loop = activeLoop();
	const other = { ...loop, id: "other" };
	const messages = [
		{ role: "user", content: "hello" },
		{ role: "custom", customType: LOOP_UI_MESSAGE_TYPE, details: { loopId: loop.id } },
		{ role: "custom", customType: LOOP_CONTINUATION_MESSAGE_TYPE, details: { loopId: loop.id } },
		{ role: "custom", customType: LOOP_CONTINUATION_MESSAGE_TYPE, details: { loopId: other.id } },
		{ role: "custom", customType: LOOP_CONTINUATION_MESSAGE_TYPE, details: { loopId: loop.id } },
	];
	const filtered = filterLoopContext(messages, loop);
	assert.equal(filtered.length, 2);
	assert.equal(filtered[0], messages[0]);
	assert.equal((filtered[1] as { customType?: string }).customType, LOOP_CONTINUATION_MESSAGE_TYPE);
	assert.deepEqual((filtered[1] as { details?: unknown }).details, { loopId: loop.id });
	assert.deepEqual(filterLoopContext(messages, { ...loop, status: "approved" }), [
		messages[0],
	]);
});

test("context filter keeps the newest planning prompt only while drafting", () => {
	const draft = createLoop("plan it", { now: NOW });
	const planA = { role: "custom", customType: LOOP_PLAN_MESSAGE_TYPE, details: { loopId: draft.id } };
	const planB = { role: "custom", customType: LOOP_PLAN_MESSAGE_TYPE, details: { loopId: draft.id } };
	const messages = [planA, planB, { role: "user", content: "hi" }];
	assert.deepEqual(filterLoopContext(messages, draft), [planB, messages[2]]);
	assert.deepEqual(filterLoopContext(messages, null), [messages[2]]);
});

test("a paused, stopped, or reviewed loop carries no continuation", () => {
	const loop = activeLoop();
	const continuation = { role: "custom", customType: LOOP_CONTINUATION_MESSAGE_TYPE, details: { loopId: loop.id } };
	const messages = [{ role: "user", content: "hello" }, continuation];
	for (const status of ["paused", "stopped", "ready_for_review", "draft"] as const) {
		assert.deepEqual(filterLoopContext(messages, { ...loop, status }), [messages[0]], status);
	}
	assert.equal(filterLoopContext(messages, loop).length, 2);
});

test("a loop that is not running exposes no prompt section", () => {
	const loop = activeLoop();
	assert.match(loopPromptSection(loop) ?? "", /is in progress/);
	assert.match(loopPromptSection({ ...loop, status: "draft", criteria: [] }) ?? "", /is being drafted/);
	for (const status of ["paused", "stopped", "ready_for_review", "approved"] as const) {
		assert.equal(loopPromptSection({ ...loop, status }), null, status);
	}
});

test("check results merge onto unchanged live criteria only", () => {
	const loop = activeLoop();
	const first = loop.criteria[0]!;
	const checked = [{ ...first, met: true, lastCheck: { at: 1, exitCode: 0 } }];

	// The definition is unchanged, so the result describes this criterion.
	const merged = applyCheckResults([first], checked);
	assert.equal(merged[0]?.met, true);
	assert.deepEqual(merged[0]?.lastCheck, { at: 1, exitCode: 0 });

	// An edit keeps the id but changes the command: the result belongs to a
	// check that never ran, so it must not make the criterion ready.
	const live = [{ ...first, text: "the edited text", check: "npm run lint" }];
	const replaced = applyCheckResults(live, checked);
	assert.equal(replaced[0]?.text, "the edited text");
	assert.equal(replaced[0]?.check, "npm run lint");
	assert.equal(replaced[0]?.met, false);
	assert.equal(replaced[0]?.lastCheck, undefined);

	// Even a live criterion that still carries the old result is cleared.
	const stale = [{ ...live[0]!, met: true, lastCheck: { at: 0, exitCode: 0 } }];
	assert.equal(applyCheckResults(stale, checked)[0]?.met, false);
	assert.equal(applyCheckResults(stale, checked)[0]?.lastCheck, undefined);

	// A criterion the edit removed is not resurrected by the report.
	const added = [...live, { ...first, id: "extra" }];
	const result = applyCheckResults(added, checked);
	assert.equal(result.length, 2);
	assert.equal(result[1]?.met, false);
});
