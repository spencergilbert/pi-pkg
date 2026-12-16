import assert from "node:assert/strict";
import test from "node:test";

import { applyDelta, createLoop, type LoopCheckResult, type LoopCriterion, type LoopState } from "../extensions/loop/state.ts";
import { loopNotice, loopStatusLine, loopStatusSegments, LOOP_STATUS_ID } from "../extensions/loop/status.ts";

const NOW = 1_700_000_000_000;

function checkResult(exitCode: number, extra: Partial<LoopCheckResult> = {}): LoopCheckResult {
	return { at: NOW, exitCode, digest: `digest-${exitCode}`, tail: "", ...extra };
}

/** Apply per-criterion patches in definition order. */
function updateCriteria(loop: LoopState, patches: Array<Partial<LoopCriterion>>): LoopState {
	return applyDelta(loop, {
		criteria: loop.criteria.map((criterion, index) => ({ ...criterion, ...patches[index] })),
		updatedAt: NOW,
	});
}

test("the footer status id is a single stable slot", () => {
	assert.equal(LOOP_STATUS_ID, "loop");
});

test("a draft without criteria says so", () => {
	const loop = createLoop("make it green", { now: NOW });
	assert.equal(loopStatusLine(loop), "○ · make-it-green · draft · turn 0/40 · no criteria yet");
});

test("active checks that have not run are pending", () => {
	const loop = createLoop("make the suite green", { checks: ["npm test", "npm run lint"], maxTurns: 12, now: NOW });
	assert.equal(loopStatusLine(loop), "● · make-the-suite-green · active · turn 0/12 · 0/2 met · checks pending");
});

test("the latest unfinished check summarizes the line", () => {
	let loop = createLoop("make the suite green", { checks: ["npm test", "npm run lint"], maxTurns: 12, now: NOW });
	loop = updateCriteria(loop, [
		{ met: true, lastCheck: checkResult(0) },
		{ met: false, lastCheck: checkResult(1, { at: NOW + 1000 }) },
	]);
	assert.equal(loopStatusLine(loop), "● · make-the-suite-green · active · turn 0/12 · 1/2 met · check exit 1");
});

test("a timed-out check is named as such", () => {
	let loop = createLoop("make the suite green", { checks: ["npm test"], now: NOW });
	loop = updateCriteria(loop, [{ lastCheck: checkResult(124, { timedOut: true }) }]);
	assert.equal(loopStatusLine(loop), "● · make-the-suite-green · active · turn 0/40 · 0/1 met · check timed out");
});

test("all checks passing is one segment", () => {
	let loop = createLoop("make the suite green", { checks: ["npm test"], now: NOW });
	loop = updateCriteria(loop, [{ met: true, lastCheck: checkResult(0) }]);
	assert.equal(loopStatusLine(loop), "● · make-the-suite-green · active · turn 0/40 · 1/1 met · checks pass");
});

test("judged-only loops report no checks", () => {
	let loop = createLoop("write the design note", { now: NOW });
	loop = applyDelta(loop, {
		status: "active",
		criteria: [{ id: "c1", text: "the note reads well", kind: "judged", met: false }],
		turn: 3,
		updatedAt: NOW,
	});
	assert.equal(loopStatusLine(loop), "● · write-the-design-note · active · turn 3/40 · 0/1 met · no checks");
});

test("the status segment follows the loop state", () => {
	const loop = applyDelta(createLoop("make the suite green", { checks: ["npm test"], now: NOW }), {
		status: "paused",
		stopReason: "aborted",
		stopDetail: "the run was aborted",
		updatedAt: NOW,
	});
	assert.equal(loopStatusLine(loop), "◐ · make-the-suite-green · paused · turn 0/40 · 0/1 met · checks pending");
});

test("segments carry the tone the footer renders", () => {
	let loop = createLoop("make the suite green", { checks: ["npm test", "npm run lint"], maxTurns: 12, now: NOW });
	loop = updateCriteria(loop, [
		{ met: true, lastCheck: checkResult(0) },
		{ met: false, lastCheck: checkResult(1, { at: NOW + 1000 }) },
	]);
	const segments = loopStatusSegments(loop);
	assert.deepEqual(
		segments.map((segment) => segment.text),
		["●", "make-the-suite-green", "active", "turn 0/12", "1/2 met", "check exit 1"],
	);
	assert.deepEqual(
		segments.map((segment) => segment.tone),
		["accent", "accent", "accent", "dim", "muted", "error"],
	);
	assert.equal(segments[1].bold, true, "the loop name is bold");
	assert.equal(segments[4].bold, false, "partial criteria are not bold");
});

test("done and terminal states change icon and tone", () => {
	const loop = createLoop("make the suite green", { checks: ["npm test"], now: NOW });
	assert.equal(loopStatusSegments(loop)[0].tone, "accent");

	const ready = applyDelta(loop, { status: "ready_for_review", updatedAt: NOW });
	assert.equal(loopStatusSegments(ready)[0].text, "◆");
	assert.equal(loopStatusSegments(ready)[0].tone, "success");

	const stopped = applyDelta(loop, { status: "stopped", stopReason: "turn_cap", updatedAt: NOW });
	assert.equal(loopStatusSegments(stopped)[0].text, "■");
	assert.equal(loopStatusSegments(stopped)[0].tone, "error");

	const paused = applyDelta(loop, { status: "paused", stopReason: "aborted", updatedAt: NOW });
	assert.equal(loopStatusSegments(paused)[0].text, "◐");
	assert.equal(loopStatusSegments(paused)[0].tone, "warning");

	const approved = applyDelta(loop, { status: "approved", approvedAt: NOW, updatedAt: NOW });
	assert.equal(loopStatusSegments(approved)[0].text, "✔");
	assert.equal(loopStatusSegments(approved)[0].tone, "success");
});

test("a continuing or approved loop has no notice", () => {
	const draft = createLoop("make it green", { now: NOW });
	assert.equal(loopNotice(draft), null);
	const active = createLoop("make it green", { checks: ["npm test"], now: NOW });
	assert.equal(loopNotice(active), null);
	const approved = applyDelta(active, { status: "approved", approvedAt: NOW, updatedAt: NOW });
	assert.equal(loopNotice(approved), null);
});

test("review and stop states notify with the next command", () => {
	const loop = createLoop("make the suite green", { checks: ["npm test"], now: NOW });
	const review = loopNotice(applyDelta(loop, { status: "ready_for_review", updatedAt: NOW }));
	assert.equal(review?.level, "info");
	assert.match(review?.message ?? "", /^◆ Loop .*ready for review/);
	assert.match(review?.message ?? "", /\/loop approve/);

	const paused = loopNotice(
		applyDelta(loop, { status: "paused", stopReason: "aborted", stopDetail: "the run was aborted", updatedAt: NOW }),
	);
	assert.equal(paused?.level, "info");
	assert.match(paused?.message ?? "", /^◐ Loop .*paused: aborted/);
	assert.match(paused?.message ?? "", /\/loop resume/);

	const stopped = loopNotice(
		applyDelta(loop, { status: "stopped", stopReason: "turn_cap", stopDetail: "reached 40 turns", updatedAt: NOW }),
	);
	assert.equal(stopped?.level, "warning");
	assert.match(stopped?.message ?? "", /^■ Loop .*stopped: turn cap reached/);
});

test("running checks replace the last-check segment and carry elapsed time", () => {
	const loop = createLoop("make the suite green", { checks: ["npm test", "npm run lint"], maxTurns: 12, now: NOW });
	const active = loopStatusLine(loop, loop.name, {
		completed: 0,
		total: 2,
		current: "npm test",
		startedAt: NOW,
	}, NOW + 12_400);
	assert.equal(active, "● · make-the-suite-green · active · turn 0/12 · 0/2 met · running check 1/2: npm test (12s)");

	const between = loopStatusLine(loop, loop.name, {
		completed: 1,
		total: 2,
		startedAt: NOW,
	}, NOW + 65_000);
	assert.equal(between, "● · make-the-suite-green · active · turn 0/12 · 0/2 met · running checks 1/2 (1m 05s)");
});

test("running check labels stay on one line and are bounded", () => {
	const loop = createLoop("make the suite green", { checks: ["npm test"], now: NOW });
	const line = loopStatusLine(loop, loop.name, {
		completed: 0,
		total: 1,
		current: `echo ${"x".repeat(100)}\nmore`,
		startedAt: NOW,
	}, NOW);
	const segment = loopStatusSegments(loop, loop.name, {
		completed: 0,
		total: 1,
		current: `echo ${"x".repeat(100)}\nmore`,
		startedAt: NOW,
	}, NOW).at(-1);
	assert.equal(segment?.tone, "accent");
	assert.ok(segment && segment.text.length < 100);
	assert.doesNotMatch(line, /\n/);
	assert.match(line, /…/);
});
