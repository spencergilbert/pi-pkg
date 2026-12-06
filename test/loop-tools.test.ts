import assert from "node:assert/strict";
import test from "node:test";

import { harness, LOOP_TOOLS, type Harness } from "./loop-harness.ts";
import { LOOP_ENTRY_TYPE, LOOP_STATE_VERSION } from "../extensions/loop/state.ts";

test("loop tools register inactive and start with no active loop tools", (t) => {
	const h = harness();
	t.after(h.cleanup);

	for (const name of LOOP_TOOLS) {
		assert.equal(h.tool(name)?.defaultActive, false, `${name} registers inactive`);
	}
	assert.deepEqual(h.getActiveTools(), []);
});

test("no loop: get_loop returns a hint, report_loop errors clearly", async (t) => {
	const h = harness();
	t.after(h.cleanup);

	await h.run("session_start");

	const read = await h.call("get_loop");
	const payload = JSON.parse(read.content[0].text);
	assert.equal(payload.loop, null);
	assert.match(payload.hint, /\/loop/);
	await assert.rejects(() => h.call("report_loop", { summary: "anything" }), /no loop exists/i);
	assert.deepEqual(h.getActiveTools(), []);
});

test("the footer status follows the loop and clears with it", async (t) => {
	const h = harness();
	t.after(h.cleanup);

	await h.run("session_start");
	assert.equal(h.getStatus("loop"), undefined);

	await h.command('fix the suite --check "true"');
	assert.match(h.getStatus("loop") ?? "", /^● · fix-the-suite · active · turn 0\/40 · 0\/1 met · checks pending$/);

	await h.command("pause");
	assert.match(h.getStatus("loop") ?? "", /^◐ · fix-the-suite · paused · /);

	await h.command("clear");
	assert.equal(h.getStatus("loop"), undefined);
});

test("resume starts the continuation turn", async (t) => {
	const h = harness();
	t.after(h.cleanup);

	await h.run("session_start");
	await h.command('fix the suite --check "true"');
	await h.command("pause");
	await h.command("resume");

	assert.match(h.getStatus("loop") ?? "", /active/);
	const sent = h.messages.at(-1);
	assert.ok(sent, "resume sent a message");
	assert.equal(sent.message.customType, "loop-continuation");
	assert.equal(sent.options.triggerTurn, true);
	assert.equal(sent.message.display, false);
	assert.match(sent.message.content, /Continue the loop/);
	assert.equal(typeof sent.message.details.loopId, "string");
});

test("pause aborts a run in flight but not an idle loop", async (t) => {
	const h = harness();
	t.after(h.cleanup);

	await h.run("session_start");
	await h.command('fix the suite --check "true"');

	h.setIdle(false);
	await h.command("pause");
	assert.equal(h.aborts, 1, "pause mid-run aborts the run");
	assert.match(h.getStatus("loop") ?? "", /paused/);

	h.setIdle(true);
	await h.command("resume");
	await h.command("pause");
	assert.equal(h.aborts, 1, "pause while idle does not abort");
});

test("a draft activates only loop_propose_criteria and clear removes it", async (t) => {
	const h = harness();
	t.after(h.cleanup);
	h.setActiveTools(["read", "bash"]);

	await h.command("write the docs");
	const draft = await h.snapshot();
	assert.equal(draft.status, "draft");
	assert.deepEqual(h.getActiveTools(), ["read", "bash", "loop_propose_criteria"]);

	await h.command("clear");
	assert.deepEqual(h.getActiveTools(), ["read", "bash"]);
});

test("an active loop activates get_loop and report_loop, and reports drive review", async (t) => {
	const h = harness();
	t.after(h.cleanup);

	await h.command("fix the bug --check true");
	assert.equal((await h.snapshot()).status, "active");
	assert.deepEqual(h.getActiveTools(), ["get_loop", "report_loop"]);

	const reported = await h.call("report_loop", {
		summary: "patched the bug",
		files: ["src/a.ts", "src/a.ts", "src/b.ts"],
		done: true,
	});
	const afterReport = reported.details.loop;
	assert.equal(afterReport.progress.summary, "patched the bug");
	assert.deepEqual(afterReport.progress.files, ["src/a.ts", "src/b.ts"]);
	assert.equal(afterReport.progress.doneClaim, true);
	assert.equal(afterReport.criteria[0].met, false, "a report never marks a check met");
	assert.equal(afterReport.criteria[0].approved, false, "a report never approves a criterion");

	await h.run("agent_start");
	const settled = (await h.run("agent_before_settle", {
		outcome: "completed",
		context: { pendingMessages: [] },
		entries: [],
	})) as { continue: boolean };
	assert.equal(settled.continue, false);

	const reviewed = await h.snapshot();
	assert.equal(reviewed.status, "ready_for_review");
	assert.equal(reviewed.criteria[0].met, true, "the harness check marked it met");
	assert.deepEqual(h.getActiveTools(), []);
});

test("a done claim reviews a judged loop without certifying it, and approve removes tools", async (t) => {
	const h = harness({ hasUI: true });
	t.after(h.cleanup);

	await h.command("write a haiku");
	assert.equal((await h.snapshot()).status, "draft");
	assert.deepEqual(h.getActiveTools(), ["loop_propose_criteria"]);

	const proposal = await h.call("loop_propose_criteria", {
		criteria: [{ text: "the haiku is good", kind: "judged" }],
	});
	assert.equal(proposal.details.approved, true);
	assert.equal((await h.snapshot()).status, "active");
	assert.deepEqual(h.getActiveTools(), ["get_loop", "report_loop"]);

	await h.run("agent_start");
	await h.call("report_loop", { summary: "wrote it", done: true });
	await h.run("agent_before_settle", {
		outcome: "completed",
		context: { pendingMessages: [] },
		entries: [],
	});

	const reviewed = await h.snapshot();
	assert.equal(reviewed.status, "ready_for_review");
	assert.equal(reviewed.criteria[0].met, false, "the model cannot mark a judged criterion met");
	assert.equal(reviewed.criteria[0].approved, false, "the model cannot approve a judged criterion");
	assert.deepEqual(h.getActiveTools(), []);

	await h.command("approve");
	const approved = await h.snapshot();
	assert.equal(approved.status, "approved");
	assert.equal(approved.criteria[0].approved, true);
	assert.deepEqual(h.getActiveTools(), []);
});

test("needs_input pauses the loop and pauses remove the tools", async (t) => {
	const h = harness();
	t.after(h.cleanup);

	await h.command("write docs --check true");
	await h.run("agent_start");
	await h.call("report_loop", { summary: "need a target branch", needs_input: true });
	await h.run("agent_before_settle", {
		outcome: "completed",
		context: { pendingMessages: [] },
		entries: [],
	});

	const paused = await h.snapshot();
	assert.equal(paused.status, "paused");
	assert.equal(paused.stopReason, "follow_up");
	assert.equal(paused.stopDetail, "the model asked for input");
	assert.deepEqual(h.getActiveTools(), []);
});

test("restoring a branch pauses the tool set to match that branch", async (t) => {
	const h = harness();
	t.after(h.cleanup);

	await h.command("fix the bug --check true");
	const loop = await h.snapshot();
	assert.deepEqual(h.getActiveTools(), ["get_loop", "report_loop"]);

	h.entries.push({
		type: "custom",
		customType: LOOP_ENTRY_TYPE,
		data: {
			version: LOOP_STATE_VERSION,
			action: "delta",
			loopId: loop.id,
			delta: { status: "paused" },
		},
	});
	await h.run("session_tree");

	assert.equal((await h.snapshot()).status, "paused");
	assert.deepEqual(h.getActiveTools(), []);
});

async function reviewLoop(h: Harness): Promise<void> {
	await h.command('fix the bug --check "true"');
	await h.startRun();
	await h.settle();
	assert.equal((await h.snapshot()).status, "ready_for_review");
}

test("the review status view offers actions, Close first and Approve last", async (t) => {
	const h = harness({ hasUI: true, select: "Close" });
	t.after(h.cleanup);
	await reviewLoop(h);

	await h.command("status");
	assert.equal(h.dialogs.length, 1, "a selector is shown");
	assert.deepEqual(h.dialogs[0].options, [
		"Close",
		"Resume (another turn)",
		"Edit contract",
		"Approve (terminal)",
	]);
	assert.match(h.dialogs[0].title, /ready for review \(1\/1 criteria met\)/);

	assert.equal((await h.snapshot()).status, "ready_for_review", "Close leaves the loop in review");
	assert.match(h.messages.at(-1)?.message.content ?? "", /Commands: \/loop approve/);
});

test("cancelling the selector falls back to the summary", async (t) => {
	const h = harness({ hasUI: true, select: undefined });
	t.after(h.cleanup);
	await reviewLoop(h);

	await h.command("status");
	assert.equal(h.dialogs.length, 1);
	assert.equal((await h.snapshot()).status, "ready_for_review");
	assert.match(h.messages.at(-1)?.message.content ?? "", /ready for review/);
});

test("approving from the selector approves the loop", async (t) => {
	const h = harness({ hasUI: true, select: "Approve (terminal)" });
	t.after(h.cleanup);
	await reviewLoop(h);

	await h.command("status");
	const approved = await h.snapshot();
	assert.equal(approved.status, "approved");
	assert.equal(approved.criteria[0].approved, false, "a check criterion is met, not user-approved");
	assert.deepEqual(h.getActiveTools(), []);
	assert.match(h.messages.at(-1)?.message.content ?? "", /approved/);
});

test("resuming from the selector starts a continuation turn", async (t) => {
	const h = harness({ hasUI: true, select: "Resume (another turn)" });
	t.after(h.cleanup);
	await reviewLoop(h);

	await h.command("status");
	assert.equal((await h.snapshot()).status, "active");
	const sent = h.messages.at(-1);
	assert.equal(sent?.message.customType, "loop-continuation");
	assert.equal(sent?.options.triggerTurn, true);
});

test("the status view stays a summary without a UI", async (t) => {
	const h = harness();
	t.after(h.cleanup);
	await reviewLoop(h);

	await h.command("status");
	assert.equal(h.dialogs.length, 0, "no selector in non-interactive mode");
	assert.equal((await h.snapshot()).status, "ready_for_review");
	assert.match(h.messages.at(-1)?.message.content ?? "", /Commands: \/loop approve/);
});
