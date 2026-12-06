import assert from "node:assert/strict";
import test from "node:test";

import {
	assembleSpec,
	fitMessages,
	isAcknowledgement,
	isHarnessCommand,
	MAX_SPEC_BYTES,
	renderSpec,
	selectMessages,
	type LoopContract,
	type UserMessage,
} from "../extensions/review/spec.ts";

function messages(...texts: string[]): UserMessage[] {
	return texts.map((text) => ({ text }));
}

test("acknowledgements are whole messages only", () => {
	assert.equal(isAcknowledgement("yes"), true);
	assert.equal(isAcknowledgement("Yes."), true);
	assert.equal(isAcknowledgement("  OK  "), true);
	assert.equal(isAcknowledgement("lgtm!"), true);
	assert.equal(isAcknowledgement("yes, but keep the exit code"), false);
	assert.equal(isAcknowledgement("use tabs"), false);
	assert.equal(isAcknowledgement("go ahead and delete the old flag"), false);
});

test("harness commands are recognised by a leading slash", () => {
	assert.equal(isHarnessCommand("/review main"), true);
	assert.equal(isHarnessCommand("  /loop add a flag"), true);
	assert.equal(isHarnessCommand("review main"), false);
	assert.equal(isHarnessCommand("paths like src/main.ts"), false);
});

test("selectMessages drops commands and consent, keeping refinements in order", () => {
	const selected = selectMessages(
		messages(
			"Add a --dry-run flag to loop clear.",
			"yes",
			"/loop status",
			"  ",
			"don't overload --force; add a separate flag",
			"ok",
			"and it must work when the loop is paused",
		),
	);
	assert.deepEqual(selected, [
		"Add a --dry-run flag to loop clear.",
		"don't overload --force; add a separate flag",
		"and it must work when the loop is paused",
	]);
});

test("specs under the cap keep every message", () => {
	const result = fitMessages(["task one", "refinement", "another refinement"], 1024);
	assert.deepEqual(result, { kept: ["task one", "refinement", "another refinement"], elided: 0 });
});

test("an over-cap spec keeps the task and the latest refinements", () => {
	const texts = ["TASK", ...Array.from({ length: 5 }, (_, index) => `M${index + 1} ${"x".repeat(60)}`)];
	const spec = assembleSpec({ messages: messages(...texts), maxBytes: 200 });
	assert.equal(spec.source, "session");
	assert.match(spec.text, /TASK/);
	assert.match(spec.text, /M5 /);
	assert.match(spec.text, /omitted; they may contain requirements/);
	assert.doesNotMatch(spec.text, /M1 /);
	assert.ok(Buffer.byteLength(spec.text, "utf8") <= 200);
	assert.ok(spec.elided > 0);
});

test("a single paste larger than the budget is truncated with a marker", () => {
	const spec = assembleSpec({ messages: messages("y".repeat(400)), maxBytes: 120 });
	assert.match(spec.text, /\[truncated\]$/);
	assert.ok(Buffer.byteLength(spec.text, "utf8") <= 120);
});

test("an explicit spec wins over a loop and the session", () => {
	const spec = assembleSpec({
		explicit: "Keep the exit codes stable.",
		loop: { status: "active", request: "loop request", criteria: [] },
		messages: messages("session request"),
	});
	assert.equal(spec.source, "explicit");
	assert.equal(spec.text, "Keep the exit codes stable.");
	assert.equal(spec.detail, "`--for`");
});

test("a loop contributes its request and criteria while the work is in hand", () => {
	const spec = assembleSpec({
		loop: {
			name: "fallback",
			status: "ready_for_review",
			request: "Add a git fallback to checkpoint",
			criteria: [{ text: "the git path is covered by a test", check: "npm test" }],
		},
		messages: messages("session request"),
	});
	assert.equal(spec.source, "loop");
	assert.equal(spec.detail, 'loop contract "fallback" (request + 1 criterion)');
	assert.match(spec.text, /Add a git fallback to checkpoint/);
	assert.match(spec.text, /1\. the git path is covered by a test — check: `npm test`/);
});

test("a finished loop is history, not a spec", () => {
	const loop: LoopContract = { status: "approved", request: "old work", criteria: [{ text: "x" }] };
	const spec = assembleSpec({ loop, messages: messages("current request") });
	assert.equal(spec.source, "session");
	assert.match(spec.text, /current request/);
});

test("loop criteria never carry the agent's own claims", () => {
	// Fields a LoopState does contain, deliberately absent from LoopContract.
	const loop = {
		status: "active",
		request: "Add the check runner",
		criteria: [{ text: "the runner has a timeout", check: "npm test", met: true, approved: true, evidence: "ran it" }],
	} as unknown as LoopContract;
	const spec = assembleSpec({ loop });
	assert.equal(spec.source, "loop");
	assert.match(spec.text, /the runner has a timeout/);
	assert.doesNotMatch(spec.text, /ran it/);
	assert.doesNotMatch(spec.text, /met|approved|evidence/);
});

test("no loop and no session leaves the spec empty, not invented", () => {
	const spec = assembleSpec({ messages: [] });
	assert.equal(spec.source, "none");
	assert.equal(spec.text, "");
	assert.match(spec.detail, /no request was captured/);
	assert.match(renderSpec(spec), /No request was captured for this change/);
});

test("a session spec counts what it keeps and what it drops", () => {
	const many = Array.from({ length: 6 }, (_, index) => `R${index + 1} ${"z".repeat(80)}`);
	const spec = assembleSpec({ messages: messages("TASK", ...many), maxBytes: 260 });
	assert.equal(spec.source, "session");
	assert.match(spec.detail, /^\d+ messages from this session, \d+ omitted$/);
	assert.equal(spec.elided, 6 - (Number(/^(\d+) messages/.exec(spec.detail)?.[1] ?? 0) - 1));
	assert.match(renderSpec(spec), /^## What was asked\n\n- TASK/);
	assert.match(spec.text, /R6 /);
	assert.doesNotMatch(spec.text, /R1 /);
});

test("the cap defaults to the module constant", () => {
	const spec = assembleSpec({ messages: messages("a".repeat(MAX_SPEC_BYTES + 100)) });
	assert.ok(spec.elided === 0);
	assert.match(spec.text, /\[truncated\]$/);
});
