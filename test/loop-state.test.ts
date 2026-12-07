import assert from "node:assert/strict";
import test from "node:test";

import {
	applyDelta,
	buildCriteriaFromEdits,
	createLoop,
	criteriaFromChecks,
	resumeLoop,
	doneCount,
	isUnfinishedLoop,
	LOOP_ENTRY_TYPE,
	MAX_CRITERIA,
	metCount,
	normalizeLoop,
	reduceLoopEntries,
	slugify,
	statusLabel,
	stopReasonLabel,
	type CriterionKind,
	type LoopCriterion,
	type LoopEntryData,
	type LoopState,
} from "../extensions/loop/state.ts";

function entry(data: LoopEntryData): { type: string; customType: string; data: unknown } {
	return { type: "custom", customType: LOOP_ENTRY_TYPE, data };
}

const NOW = 1_700_000_000_000;

test("slugify lowercases and joins words with hyphens", () => {
	assert.equal(slugify("Fix the flaky Test!! in http server"), "fix-the-flaky-test-in-http-server");
	assert.equal(slugify("  --  "), "loop");
	assert.equal(slugify("Ünïcode Cafés"), "unicode-cafes");
});

test("slugify caps the slug without leaving a trailing hyphen", () => {
	const slug = slugify("word ".repeat(40));
	assert.ok(slug.length <= 40, slug);
	assert.ok(!slug.endsWith("-"), slug);
});

test("createLoop without checks is a draft with default brakes", () => {
	const loop = createLoop("fix the flaky test", { now: NOW });
	assert.equal(loop.status, "draft");
	assert.equal(loop.name, "fix-the-flaky-test");
	assert.equal(loop.request, "fix the flaky test");
	assert.deepEqual(loop.criteria, []);
	assert.equal(loop.turn, 0);
	assert.equal(loop.tokensUsed, 0);
	assert.equal(loop.createdAt, NOW);
	assert.equal(loop.updatedAt, NOW);
	assert.equal(loop.shortId, loop.id.slice(0, 8));
	assert.deepEqual(loop.brakes, { maxTurns: 40, noProgressTurns: 3, identicalFailures: 3 });
});

test("createLoop with checks is active and freezes the commands", () => {
	const loop = createLoop("ship it", { name: "Release", checks: ["npm test", "git diff --quiet"], maxTurns: 7, now: NOW });
	assert.equal(loop.status, "active");
	assert.equal(loop.name, "Release");
	assert.equal(loop.brakes.maxTurns, 7);
	assert.equal(loop.criteria.length, 2);
	for (const criterion of loop.criteria) {
		assert.equal(criterion.kind, "check");
		assert.equal(criterion.check, criterion.text);
		assert.equal(criterion.met, false);
	}
});

test("createLoop validates inputs", () => {
	assert.throws(() => createLoop("   "), /must not be empty/);
	assert.throws(() => createLoop("x".repeat(4_001)), /too long/);
	assert.throws(() => createLoop("x", { maxTurns: 0 }), /positive integer/);
	assert.throws(() => createLoop("x", { name: "  " }), /must not be empty/);
	assert.throws(() => criteriaFromChecks(["  "]), /must not be empty/);
	assert.throws(() => criteriaFromChecks(Array.from({ length: MAX_CRITERIA + 1 }, () => "true")), /too many/);
});

test("reduceLoopEntries returns null for an empty or unrelated branch", () => {
	assert.equal(reduceLoopEntries([]), null);
	assert.equal(reduceLoopEntries([{ type: "message" }]), null);
	assert.equal(reduceLoopEntries([{ type: "custom", customType: "goal", data: {} }]), null);
});

test("reduceLoopEntries replays set, delta, and clear in order", () => {
	const loop = createLoop("fix it", { now: NOW });
	const entries = [
		entry({ version: 1, action: "set", loopId: loop.id, loop }),
		entry({ version: 1, action: "delta", loopId: loop.id, delta: { turn: 1, status: "active", updatedAt: NOW + 1 } }),
		entry({ version: 1, action: "delta", loopId: "someone-else", delta: { turn: 99 } }),
	];
	const reduced = reduceLoopEntries(entries);
	assert.equal(reduced?.turn, 1);
	assert.equal(reduced?.status, "active");
	assert.equal(reduced?.updatedAt, NOW + 1);
	assert.equal(reduceLoopEntries([...entries, entry({ version: 1, action: "clear", loopId: loop.id })]), null);
});

test("reduceLoopEntries lets a later set replace the loop", () => {
	const first = createLoop("first", { now: NOW });
	const second = createLoop("second", { now: NOW + 1 });
	const reduced = reduceLoopEntries([
		entry({ version: 1, action: "set", loopId: first.id, loop: first }),
		entry({ version: 1, action: "set", loopId: second.id, loop: second }),
	]);
	assert.equal(reduced?.id, second.id);
});

test("reduceLoopEntries ignores deltas without a matching loop", () => {
	const loop = createLoop("fix it", { now: NOW });
	const reduced = reduceLoopEntries([
		entry({ version: 1, action: "set", loopId: loop.id, loop }),
		entry({ version: 1, action: "delta", loopId: loop.id, delta: { turn: 5 } }),
		entry({ version: 1, action: "delta", loopId: "other", delta: { turn: 99 } }),
	]);
	assert.equal(reduced?.turn, 5);
});

test("applyDelta merges only present fields and clears stop state explicitly", () => {
	const loop = createLoop("fix it", { checks: ["true"], now: NOW });
	const patched = applyDelta(loop, { turn: 3, tokensUsed: 120, status: "stopped", stopReason: "turn_cap", updatedAt: NOW + 5 });
	assert.equal(patched.turn, 3);
	assert.equal(patched.tokensUsed, 120);
	assert.equal(patched.status, "stopped");
	assert.equal(patched.stopReason, "turn_cap");
	assert.equal(patched.request, loop.request);
	assert.equal(patched.updatedAt, NOW + 5);

	const resumed = applyDelta(patched, { status: "active", stopReason: null, stopDetail: null });
	assert.equal(resumed.status, "active");
	assert.equal(resumed.stopReason, undefined);
	assert.equal(resumed.stopDetail, undefined);
});

test("normalizeLoop downgrades active loops without criteria", () => {
	const loop = createLoop("fix it", { checks: ["true"], now: NOW });
	const normalized = normalizeLoop({ ...loop, criteria: [] });
	assert.equal(normalized?.status, "draft");
});

test("normalizeLoop drops malformed criteria and derives shortId from id", () => {
	const loop = createLoop("fix it", { now: NOW });
	const normalized = normalizeLoop({
		...loop,
		id: "abcdef12-0000-0000-0000-000000000000",
		shortId: "nonsense",
		criteria: [
			{ text: "ok", kind: "judged" },
			{ text: "", kind: "check" },
			{ text: "cmd", kind: "check", check: "npm test" },
			null,
		],
	});
	assert.equal(normalized?.shortId, "abcdef12");
	assert.equal(normalized?.criteria.length, 2);
	assert.equal(normalized?.criteria[1].check, "npm test");
});

test("normalizeLoop rejects values without a request", () => {
	assert.equal(normalizeLoop({ status: "draft" }), null);
	assert.equal(normalizeLoop("nope"), null);
});

test("buildCriteriaFromEdits keeps results for unchanged definitions", () => {
	const original: LoopCriterion[] = [
		{ id: "c1", text: "npm test", kind: "check", check: "npm test", met: true, lastCheck: { at: 1, exitCode: 0, tail: "ok" } },
		{ id: "c2", text: "readable", kind: "judged", met: false, evidence: "reviewed" },
	];
	const criteria = buildCriteriaFromEdits(original, [
		{ id: "c1", text: "npm test", kind: "check", check: "npm test" },
		{ id: "c2", text: "readable", kind: "judged" },
	]);
	assert.equal(criteria[0], original[0]);
	assert.equal(criteria[1], original[1]);
});

test("buildCriteriaFromEdits resets a changed definition but keeps its id", () => {
	const original: LoopCriterion[] = [
		{ id: "c1", text: "npm test", kind: "check", check: "npm test", met: true, lastCheck: { at: 1, exitCode: 0 } },
	];
	const [changed] = buildCriteriaFromEdits(original, [{ id: "c1", text: "npm test and lint", kind: "check", check: "npm test" }]);
	assert.equal(changed.id, "c1");
	assert.equal(changed.met, false);
	assert.equal(changed.lastCheck, undefined);
});

test("buildCriteriaFromEdits assigns ids to new criteria and drops unknown ids", () => {
	const [criterion] = buildCriteriaFromEdits([], [{ id: "not-real", text: "readable", kind: "judged" }]);
	assert.notEqual(criterion.id, "not-real");
	assert.ok(criterion.id.length > 0);
});

test("buildCriteriaFromEdits validates every edit", () => {
	const base: LoopCriterion[] = [{ id: "c1", text: "x", kind: "judged", met: false }];
	assert.throws(() => buildCriteriaFromEdits([], []), /at least one criterion/);
	assert.throws(
		() => buildCriteriaFromEdits([], [{ text: "  ", kind: "judged" }]),
		/text must not be empty/,
	);
	assert.throws(
		() => buildCriteriaFromEdits([], [{ text: "x", kind: "check" }]),
		/has no command/,
	);
	assert.throws(
		() => buildCriteriaFromEdits([], [{ text: "x", kind: "judged", check: "true" }]),
		/must not carry a check/,
	);
	assert.throws(
		() => buildCriteriaFromEdits([], [{ text: "x", kind: "bogus" as CriterionKind }]),
		/unknown kind/,
	);
	assert.throws(
		() =>
			buildCriteriaFromEdits(base, [
				{ id: "c1", text: "a", kind: "judged" },
				{ id: "c1", text: "b", kind: "judged" },
			]),
		/duplicate criterion id/,
	);
	assert.throws(
		() =>
			buildCriteriaFromEdits(
				[],
				Array.from({ length: MAX_CRITERIA + 1 }, (_, i) => ({ text: `c${i}`, kind: "judged" as const })),
			),
		/too many criteria/,
	);
});

test("doneCount counts met checks and human-approved judged criteria", () => {
	const loop: LoopState = {
		...createLoop("fix it", { now: NOW }),
		criteria: [
			{ id: "a", text: "a", kind: "check", check: "true", met: true },
			{ id: "b", text: "b", kind: "judged", met: false, approved: true },
			{ id: "c", text: "c", kind: "judged", met: false },
		],
	};
	assert.equal(metCount(loop), 1);
	assert.equal(doneCount(loop), 2);
});

test("status helpers are total", () => {
	assert.equal(statusLabel("ready_for_review"), "ready for review");
	assert.equal(stopReasonLabel("repeated_failure"), "same check failed repeatedly");
	assert.equal(isUnfinishedLoop(createLoop("x", { now: NOW })), true);
	assert.equal(isUnfinishedLoop({ ...createLoop("x", { now: NOW }), status: "approved" }), false);
});

test("resuming a turn-capped loop grants another window", () => {
	const base = { ...createLoop("ship it", { now: NOW }), status: "stopped" as const, turn: 40, stopReason: "turn_cap" as const };
	const resumed = resumeLoop(base, NOW + 1);
	assert.equal(resumed.status, "active");
	assert.equal(resumed.turn, 40, "the counter is history, not something to rewind");
	assert.equal(resumed.brakes.maxTurns, 80);
	assert.equal(resumed.stopReason, undefined);
});

test("resuming does not touch brakes that did not fire", () => {
	const base = { ...createLoop("ship it", { now: NOW }), status: "paused" as const, turn: 7 };
	const resumed = resumeLoop(base, NOW + 1);
	assert.equal(resumed.brakes.maxTurns, base.brakes.maxTurns);
	assert.equal(resumed.brakes.noProgressTurns, base.brakes.noProgressTurns);
});

test("resuming restarts the consecutive counters but keeps their evidence", () => {
	const loop = createLoop("ship it", { now: NOW });
	const criterion: LoopCriterion = {
		id: "c1",
		text: "tests pass",
		kind: "check",
		check: "npm test",
		met: false,
		lastCheck: {
			at: NOW,
			exitCode: 1,
			durationMs: 5,
			digest: "abc",
			tail: "1 failing",
			identicalFailures: 3,
		},
	};
	const resumed = resumeLoop({ ...loop, status: "stopped", criteria: [criterion], progress: { ...loop.progress, idleTurns: 2 } }, NOW + 1);
	assert.equal(resumed.progress.idleTurns, 0);
	assert.equal(resumed.criteria[0]?.lastCheck?.identicalFailures, 0);
	assert.equal(resumed.criteria[0]?.lastCheck?.tail, "1 failing");
});

test("a paused loop keeps why it paused through a reload", () => {
	const loop = createLoop("ship it --check true", { now: NOW });
	const paused = { ...loop, status: "paused" as const, stopReason: "aborted" as const, stopDetail: "the run was aborted" };
	const normalized = normalizeLoop({ ...paused, version: 1 }, NOW + 1);
	assert.equal(normalized?.stopReason, "aborted");
	assert.equal(normalized?.stopDetail, "the run was aborted");
});
