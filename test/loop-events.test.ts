/**
 * Event-level tests for the loop extension.
 *
 * The pure modules are covered elsewhere. These tests drive the registered
 * extension through the events Pi emits — a run starting, the settle boundary
 * where checks and brakes run, and `agent_settled` after an abort — against a
 * temporary non-git directory. They assert the observable contract: whether a
 * continuation entry is injected, what the loop's state and tools become, and
 * what the user is told.
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { loopCheckLogPath } from "../extensions/loop/storage.ts";
import { harness } from "./loop-harness.ts";

const FAILING_CHECK = 'test -f done.txt || { echo "missing done.txt"; exit 1; }';

test("a failing check continues with its tail, and a passing rerun reviews", (t) => {
	const h = harness();
	t.after(h.cleanup);

	return (async () => {
		await h.reload();
		await h.command(`make the suite green --check '${FAILING_CHECK}'`);
		const started = await h.snapshot();
		assert.equal(started.status, "active");

		await h.startRun();
		const first = await h.settle();
		assert.equal(first.continue, true, "a failing check keeps the loop going");
		assert.equal(first.entries.length, 2, "one delta entry plus one continuation");

		const continuing = await h.snapshot();
		assert.equal(continuing.status, "active");
		assert.equal(continuing.turn, 1);
		assert.equal(continuing.criteria[0].met, false);
		assert.equal(continuing.criteria[0].lastCheck.exitCode, 1);
		assert.equal(continuing.criteria[0].lastCheck.fingerprint, undefined, "non-git trees are never cached");
		assert.match(continuing.criteria[0].lastCheck.tail, /missing done\.txt/);

		const continuation = h.lastContinuation();
		assert.ok(continuation, "a continuation message was injected");
		assert.equal(continuation.type, "custom_message");
		assert.equal(continuation.customType, "loop-continuation");
		assert.equal(continuation.display, false);
		assert.equal(continuation.details.loopId, continuing.id);
		assert.match(continuation.content, /missing done\.txt/);
		assert.match(continuation.content, /Turn 1 \//);

		const logPath = loopCheckLogPath(h.cwd, continuing.shortId, continuing.criteria[0].id);
		assert.ok(existsSync(logPath), "the full check output is logged by criterion id");
		assert.match(readFileSync(logPath, "utf8"), /command: test -f done\.txt/);

		writeFileSync(join(h.cwd, "done.txt"), "ok\n");
		const second = await h.settle();
		assert.equal(second.continue, false, "a passing check stops the continuation");
		assert.equal(second.entries.length, 1, "only the delta entry is committed");

		const reviewed = await h.snapshot();
		assert.equal(reviewed.status, "ready_for_review");
		assert.equal(reviewed.turn, 2);
		assert.equal(reviewed.criteria[0].met, true);
		assert.deepEqual(h.getActiveTools(), [], "a reviewed loop exposes no loop tools");
		assert.match(h.notifications.at(-1)?.message ?? "", /ready for review/);
		assert.match(h.getStatus("loop") ?? "", /ready for review/);
	})();
});

test("three identical check failures stop the loop", (t) => {
	const h = harness();
	t.after(h.cleanup);

	return (async () => {
		await h.command('fix it --check "echo same output && exit 1"');
		await h.startRun();

		const first = await h.settle();
		assert.equal(first.continue, true);
		const second = await h.settle();
		assert.equal(second.continue, true);

		const third = await h.settle();
		assert.equal(third.continue, false);
		const delta = (third.entries[0] as any).data.delta;
		assert.equal(delta.criteria[0].lastCheck.identicalFailures, 3);
		const stopped = await h.snapshot();
		assert.equal(stopped.status, "stopped");
		assert.equal(stopped.stopReason, "repeated_failure");
		assert.match(stopped.stopDetail, /failed identically 3 times/);
		assert.equal(h.lastContinuation()?.customType, "loop-continuation");
		assert.equal(
			h.entries.filter((entry: any) => entry.customType === "loop-continuation").length,
			2,
			"no continuation after the stopping settle",
		);
		assert.match(h.notifications.at(-1)?.message ?? "", /stopped: same check failed repeatedly/);
	})();
});

test("the turn cap stops at the configured limit", (t) => {
	const h = harness();
	t.after(h.cleanup);

	return (async () => {
		await h.command('fix it --check "false" --max-turns 1');
		await h.startRun();

		const settled = await h.settle();
		assert.equal(settled.continue, false);
		const stopped = await h.snapshot();
		assert.equal(stopped.status, "stopped");
		assert.equal(stopped.stopReason, "turn_cap");
		assert.equal(stopped.turn, 1);
		assert.equal(stopped.stopDetail, "reached 1 turns");
		assert.match(h.notifications.at(-1)?.message ?? "", /turn cap reached/);
	})();
});

test("three idle turns stop a judged loop for no progress", (t) => {
	const h = harness({ hasUI: true });
	t.after(h.cleanup);

	return (async () => {
		await h.command("write a haiku");
		await h.startRun();
		const proposal = await h.call("loop_propose_criteria", {
			criteria: [{ text: "the haiku is good", kind: "judged" }],
		});
		assert.equal(proposal.details.approved, true);

		assert.equal((await h.settle()).continue, true);
		assert.equal((await h.settle()).continue, true);
		const third = await h.settle();
		assert.equal(third.continue, false);

		const stopped = await h.snapshot();
		assert.equal(stopped.status, "stopped");
		assert.equal(stopped.stopReason, "no_progress");
		assert.equal(stopped.progress.idleTurns, 3);
		assert.match(h.notifications.at(-1)?.message ?? "", /no progress/);
	})();
});

test("a queued user follow-up pauses instead of continuing", (t) => {
	const h = harness();
	t.after(h.cleanup);

	return (async () => {
		await h.command('fix the bug --check "true"');
		await h.startRun();

		const settled = await h.settle({ pendingMessages: 1 });
		assert.equal(settled.continue, false);
		const paused = await h.snapshot();
		assert.equal(paused.status, "paused");
		assert.equal(paused.stopReason, "follow_up");
		assert.equal(paused.stopDetail, "a user follow-up is queued");
		assert.deepEqual(h.getActiveTools(), []);
		assert.equal(h.notifications.at(-1)?.level, "info");
	})();
});

test("an aborted run pauses at agent_settled", (t) => {
	const h = harness();
	t.after(h.cleanup);

	return (async () => {
		await h.command('fix the bug --check "true"');
		await h.startRun();
		await h.endRun({ aborted: true });

		const paused = await h.snapshot();
		assert.equal(paused.status, "paused");
		assert.equal(paused.stopReason, "aborted");
		assert.equal(paused.stopDetail, "the run was aborted");
		assert.deepEqual(h.getActiveTools(), []);
		assert.match(h.notifications.at(-1)?.message ?? "", /paused: aborted/);
		assert.match(h.getStatus("loop") ?? "", /paused/);
		assert.equal(
			h.entries.filter((entry: any) => entry.customType === "loop-continuation").length,
			0,
			"an aborted run never injects a continuation",
		);
	})();
});

test("an error outcome pauses the loop", (t) => {
	const h = harness();
	t.after(h.cleanup);

	return (async () => {
		await h.command('fix the bug --check "true"');
		await h.startRun();

		const settled = await h.settle({ outcome: "error" });
		assert.equal(settled.continue, false);
		const paused = await h.snapshot();
		assert.equal(paused.status, "paused");
		assert.equal(paused.stopReason, "error");
		assert.equal(h.notifications.at(-1)?.level, "warning");
	})();
});

test("reload rebuilds the loop from the branch without starting a run", (t) => {
	const h = harness();
	t.after(h.cleanup);

	return (async () => {
		await h.command(`make the suite green --check '${FAILING_CHECK}'`);
		await h.startRun();
		await h.settle();

		const messagesBefore = h.messages.length;
		await h.reload();
		const restored = await h.snapshot();
		assert.equal(restored.status, "active");
		assert.equal(restored.turn, 1);
		assert.equal(h.messages.length, messagesBefore, "reload does not trigger a turn");
		assert.deepEqual(h.getActiveTools(), ["get_loop", "report_loop"]);

		// A branch with a paused delta is what /tree restores to.
		h.entries.push({
			type: "custom",
			customType: "loop",
			data: {
				version: 1,
				action: "delta",
				loopId: restored.id,
				delta: { status: "paused", stopReason: "aborted", stopDetail: "the run was aborted" },
			},
		});
		await h.reload("session_tree");
		const paused = await h.snapshot();
		assert.equal(paused.status, "paused");
		assert.deepEqual(h.getActiveTools(), []);
	})();
});

test("editing a ready-for-review contract demotes it to draft", (t) => {
	const h = harness({
		hasUI: true,
		editor: (_title, text) => {
			const state = JSON.parse(text);
			state.criteria[0].text = "a changed criterion";
			return JSON.stringify(state);
		},
	});
	t.after(h.cleanup);

	return (async () => {
		await h.command('fix it --check "true"');
		await h.startRun();
		await h.settle();
		await h.settle();
		assert.equal((await h.snapshot()).status, "ready_for_review");

		await h.command("edit");
		// The contract changed, so its checks are unproven again: approving it
		// now would accept a contract whose checks never ran.
		assert.equal((await h.snapshot()).status, "draft");
	})();
});

test("an edit does not revert a delta committed while the dialog was open", (t) => {
	let duringDialog: (() => Promise<void>) | undefined;
	const h = harness({
		hasUI: true,
		editor: async (_title, text) => {
			await duringDialog?.();
			const state = JSON.parse(text);
			state.request = "an edited request";
			return JSON.stringify(state);
		},
	});
	t.after(h.cleanup);

	return (async () => {
		await h.command('fix it --check "true"');
		await h.startRun();
		// report_loop lands while the modal editor owns the session.
		duringDialog = async () => {
			await h.call("report_loop", { summary: "mid-dialog progress", files: ["a.ts"], done: true });
		};

		await h.command("edit");
		const edited = await h.snapshot();
		assert.equal(edited.request, "an edited request", "the edit itself lands");
		assert.equal(edited.progress.summary, "mid-dialog progress", "the delta committed mid-dialog survives");
		assert.deepEqual(edited.progress.files, ["a.ts"]);
		assert.equal(edited.progress.doneClaim, true);
	})();
});

test("an edit after the loop reached review mid-dialog starts from the live state", (t) => {
	let duringDialog: (() => Promise<void>) | undefined;
	const h = harness({
		hasUI: true,
		editor: async (_title, text) => {
			await duringDialog?.();
			return text;
		},
	});
	t.after(h.cleanup);

	return (async () => {
		await h.command('fix it --check "true"');
		await h.startRun();
		duringDialog = async () => {
			await h.settle();
		};

		await h.command("edit");
		const edited = await h.snapshot();
		// The settle moved the loop to ready_for_review while the dialog was
		// open; the edit demotes it to draft, but must not revert it to active.
		assert.equal(edited.status, "draft");
		assert.equal(edited.turn, 1);
	})();
});

test("an edit is refused when the loop was cleared while the dialog was open", (t) => {
	let duringDialog: (() => Promise<void>) | undefined;
	const h = harness({
		hasUI: true,
		editor: async (_title, text) => {
			await duringDialog?.();
			return text;
		},
	});
	t.after(h.cleanup);

	return (async () => {
		await h.command('fix it --check "true"');
		duringDialog = async () => {
			await h.command("clear");
		};

		await h.command("edit");
		assert.equal(await h.snapshot(), null, "the cleared loop is not resurrected");
		assert.match(
			h.messages.at(-1)?.message.content ?? "",
			/changed while the editor was open; the edit was not applied/,
		);
	})();
});

test("an edit that lands while a check is running survives the settle", async (t) => {
	const h = harness({
		hasUI: true,
		editor: (_title, text) => {
			const state = JSON.parse(text);
			state.criteria[0].text = "edited during the check";
			return JSON.stringify(state);
		},
	});
	t.after(h.cleanup);

	await h.command('fix it --check "sleep 0.6"');
	await h.startRun();

	// Start the settle, then edit while its check is still running. The settle
	// reads the live contract afterwards, so this is the race planSettle must not
	// undo.
	const settling = h.settle();
	await new Promise((resolve) => setTimeout(resolve, 150));
	await h.command("edit");
	await settling;

	const after = await h.snapshot();
	assert.equal(after.criteria[0]?.text, "edited during the check");
	// The check ran against the old definition, so it cannot mark the edit met.
	assert.equal(after.criteria[0]?.met, false);
	assert.equal(after.status, "active");
});

test("the footer shows a running check with a ticking timer until settle clears it", async (t) => {
	const h = harness();
	t.after(h.cleanup);
	await h.command('fix the slow thing --check "sleep 10"');
	await h.startRun();

	const settling = h.settle();
	const waitFor = async (pattern: RegExp): Promise<void> => {
		const deadline = Date.now() + 5_000;
		while (!pattern.test(h.getStatus("loop") ?? "")) {
			assert.ok(Date.now() < deadline, `status never matched ${pattern}: ${h.getStatus("loop")}`);
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
	};

	await waitFor(/running check 1\/1: sleep 10 \([1-9]\d*s\)/);
	await h.command("pause");
	await settling;
	const status = h.getStatus("loop") ?? "";
	assert.match(status, /paused/);
	assert.doesNotMatch(status, /running check/);
});
