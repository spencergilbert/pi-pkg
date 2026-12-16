import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";

import {
	applyCheckResult,
	checkDigest,
	checkTail,
	checkTransition,
	CHECK_TIMEOUT_EXIT_CODE,
	fingerprintTree,
	formatCheckLog,
	repeatedFailureCriterion,
	runCheck,
	runLoopChecks,
	stripAnsi,
} from "../extensions/loop/checks.ts";
import {
	createLoop,
	criteriaFromChecks,
	type LoopCheckResult,
	type LoopCriterion,
} from "../extensions/loop/state.ts";
import { loopCheckLogPath, loopChecksDir } from "../extensions/loop/storage.ts";

const NOW = 1_700_000_000_000;
const temporary: string[] = [];

after(() => {
	for (const dir of temporary) rmSync(dir, { recursive: true, force: true });
});

function tempDir(git = false): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-loop-checks-"));
	temporary.push(dir);
	if (git) {
		execFileSync("git", ["init", "-q"], { cwd: dir });
		// Keep a developer's global ignore file from hiding the files each test
		// creates; the fingerprint filter is what must handle runtime state.
		execFileSync("git", ["config", "core.excludesFile", "/dev/null"], { cwd: dir });
	}
	return dir;
}

function git(dir: string, args: string[]): void {
	execFileSync("git", args, {
		cwd: dir,
		stdio: "ignore",
		env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
	});
}

function failing(digest: string, identicalFailures?: number): LoopCheckResult {
	return { at: NOW, exitCode: 1, durationMs: 12, digest, tail: "boom", identicalFailures };
}

function criterion(overrides: Partial<LoopCriterion> = {}): LoopCriterion {
	return { id: "c1", text: "npm test", kind: "check", check: "npm test", met: false, ...overrides };
}

test("stripAnsi removes color and control escapes", () => {
	assert.equal(stripAnsi("\u001b[31mred\u001b[0m"), "red");
	assert.equal(stripAnsi("plain"), "plain");
});

test("checkDigest ignores ANSI, CRLF, and trailing whitespace", () => {
	assert.equal(checkDigest("ok\n"), checkDigest("\u001b[32mok\u001b[0m\r\n"));
	assert.equal(checkDigest("a  \nb\t\n\n"), checkDigest("a\nb"));
	assert.notEqual(checkDigest("ok"), checkDigest("fail"));
});

test("checkTail keeps the last lines and caps characters", () => {
	const lines = Array.from({ length: 50 }, (_, i) => `line ${i}`);
	const tail = checkTail(lines.join("\n"));
	assert.equal(tail.split("\n").length, 40);
	assert.ok(tail.endsWith("line 49"));
	assert.equal(checkTail("x".repeat(10), 5, 4), "xxxx");
	assert.equal(checkTail("\n\n"), "");
});

test("applyCheckResult flips met on a pass and records evidence", () => {
	const failed = applyCheckResult(criterion(), { exitCode: 1, timedOut: false, durationMs: 5, digest: "a", tail: "boom" }, "fp");
	assert.equal(failed.met, false);
	assert.equal(failed.evidence, "exit 1 · 5ms");
	assert.equal(failed.lastCheck?.exitCode, 1);
	assert.equal(failed.lastCheck?.fingerprint, "fp");
	assert.equal(failed.lastCheck?.identicalFailures, 1);

	const passed = applyCheckResult(failed, { exitCode: 0, timedOut: false, durationMs: 1500, digest: "b", tail: "" }, "fp2");
	assert.equal(passed.met, true);
	assert.equal(passed.evidence, "exit 0 · 1.5s");
	assert.equal(passed.lastCheck?.identicalFailures, 0);
});

test("applyCheckResult counts identical failures and resets on a new digest", () => {
	let next = applyCheckResult(criterion(), { exitCode: 1, timedOut: false, durationMs: 1, digest: "same", tail: "boom" }, "fp");
	assert.equal(next.lastCheck?.identicalFailures, 1);
	for (const expected of [2, 3]) {
		next = applyCheckResult(next, { exitCode: 1, timedOut: false, durationMs: 1, digest: "same", tail: "boom" }, "fp");
		assert.equal(next.lastCheck?.identicalFailures, expected);
	}
	next = applyCheckResult(next, { exitCode: 1, timedOut: false, durationMs: 1, digest: "different", tail: "boom" }, "fp");
	assert.equal(next.lastCheck?.identicalFailures, 1);
	next = applyCheckResult(next, { exitCode: 0, timedOut: false, durationMs: 1, digest: "different", tail: "" }, "fp");
	assert.equal(next.lastCheck?.identicalFailures, 0);
});

test("applyCheckResult records a timeout as a failure", () => {
	const timedOut = applyCheckResult(criterion(), { exitCode: CHECK_TIMEOUT_EXIT_CODE, timedOut: true, durationMs: 5000, digest: "t", tail: "" }, "fp");
	assert.equal(timedOut.met, false);
	assert.equal(timedOut.evidence, "timed out · 5.0s");
	assert.equal(timedOut.lastCheck?.timedOut, true);
});

test("repeatedFailureCriterion and checkTransition stop after three identical failures", () => {
	const failingThree = criterion({ lastCheck: failing("same", 3) });
	assert.equal(repeatedFailureCriterion([failingThree], 3)?.id, "c1");
	assert.equal(repeatedFailureCriterion([criterion({ lastCheck: failing("same", 2) })], 3), undefined);

	const transition = checkTransition([failingThree], 3);
	assert.equal(transition?.status, "stopped");
	assert.equal(transition?.stopReason, "repeated_failure");
	assert.match(transition?.stopDetail ?? "", /failed identically 3 times/);
});

test("checkTransition prefers review when everything is done", () => {
	const done: LoopCriterion[] = [
		criterion({ met: true }),
		{ id: "c2", text: "readable", kind: "judged", met: false, approved: true },
	];
	const transition = checkTransition(done, 3);
	assert.deepEqual(transition, { status: "ready_for_review" });
	assert.equal(checkTransition([criterion()], 3), null);
});

test("runCheck runs bash -lc in the given cwd and records the exit code", async () => {
	const dir = tempDir();
	writeFileSync(join(dir, "marker.txt"), "marker\n", "utf8");
	const result = await runCheck("cat marker.txt; echo oops >&2; exit 3", { cwd: dir });
	assert.equal(result.exitCode, 3);
	assert.equal(result.timedOut, false);
	assert.match(result.output, /marker/);
	assert.match(result.output, /oops/);
	assert.match(result.tail, /oops/);
	assert.ok(result.durationMs >= 0);
});

test("runCheck kills a command at its timeout", async () => {
	const dir = tempDir();
	const result = await runCheck("sleep 10", { cwd: dir, timeoutMs: 200 });
	assert.equal(result.timedOut, true);
	assert.equal(result.exitCode, CHECK_TIMEOUT_EXIT_CODE);
	assert.ok(result.durationMs < 5000, `took ${result.durationMs}ms`);
});

test("runCheck honors an abort signal", async () => {
	const dir = tempDir();
	const controller = new AbortController();
	controller.abort();
	const result = await runCheck("sleep 10", { cwd: dir, signal: controller.signal });
	assert.equal(result.aborted, true);
	assert.equal(result.timedOut, false);
	assert.equal(result.exitCode, 130);
});

test("fingerprintTree is null outside a git repository", async () => {
	assert.equal(await fingerprintTree(tempDir()), null);
});

test("fingerprintTree follows the working tree content", async () => {
	const dir = tempDir(true);
	writeFileSync(join(dir, "a.txt"), "one\n", "utf8");
	const first = await fingerprintTree(dir);
	assert.ok(first);

	assert.equal(await fingerprintTree(dir), first);
	writeFileSync(join(dir, "a.txt"), "two\n", "utf8");
	const second = await fingerprintTree(dir);
	assert.notEqual(second, first);

	writeFileSync(join(dir, "b.txt"), "new\n", "utf8");
	const third = await fingerprintTree(dir);
	assert.notEqual(third, second);
});

test("fingerprintTree sees staged content before the first commit", async () => {
	const dir = tempDir(true);
	writeFileSync(join(dir, "a.txt"), "one\n", "utf8");
	git(dir, ["add", "a.txt"]);
	const staged = await fingerprintTree(dir);
	writeFileSync(join(dir, "a.txt"), "two\n", "utf8");
	assert.notEqual(await fingerprintTree(dir), staged);
});

test("fingerprintTree changes when a commit moves HEAD", async () => {
	const dir = tempDir(true);
	writeFileSync(join(dir, "a.txt"), "one\n", "utf8");
	git(dir, ["add", "a.txt"]);
	const before = await fingerprintTree(dir);
	git(dir, ["commit", "-qm", "one"]);
	assert.notEqual(await fingerprintTree(dir), before);
});

test("fingerprintTree ignores the loop's own runtime state", async () => {
	const dir = tempDir(true);
	writeFileSync(join(dir, "a.txt"), "one\n", "utf8");
	const before = await fingerprintTree(dir);
	mkdirSync(join(dir, ".pi", "loop", "abcdef12", "checks"), { recursive: true });
	writeFileSync(join(dir, ".pi", "loop", "abcdef12", "checks", "c1.log"), "output\n", "utf8");
	assert.equal(await fingerprintTree(dir), before);
});

test("a failed git status yields no fingerprint", async (t) => {
	const dir = tempDir(true);
	writeFileSync(join(dir, "a.txt"), "one\n", "utf8");
	assert.ok(await fingerprintTree(dir), "the tree fingerprints while git works");

	// Shadow `git` so every probe works except `status`. Without the status the
	// untracked paths are unknown, and an empty status would fingerprint a
	// changed tree as the previous one, reusing results that no longer hold.
	const bin = mkdtempSync(join(tmpdir(), "pi-loop-git-"));
	temporary.push(bin);
	const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
	writeFileSync(
		join(bin, "git"),
		`#!/bin/sh\nif [ "$1" = "status" ]; then echo "index is locked" >&2; exit 128; fi\nexec ${real} "$@"\n`,
		{ mode: 0o755 },
	);
	const saved = process.env.PATH;
	process.env.PATH = `${bin}:${saved}`;
	t.after(() => {
		process.env.PATH = saved;
	});
	// Only the status is broken; every other probe still answers.
	assert.throws(() => execFileSync("git", ["status"], { cwd: dir, stdio: "ignore" }));
	assert.match(execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: dir, encoding: "utf8" }), /pi-loop-checks-/);

	assert.equal(await fingerprintTree(dir), null);
});

test("formatCheckLog carries the command, outcome, and full output", () => {
	const log = formatCheckLog(criterion(), {
		exitCode: 1,
		timedOut: false,
		aborted: false,
		durationMs: 42,
		output: "boom\n",
		digest: "d",
		tail: "boom",
		truncated: false,
	}, "fp");
	assert.match(log, /command: npm test/);
	assert.match(log, /exit: 1/);
	assert.match(log, /fingerprint: fp/);
	assert.match(log, /boom\n$/);
});

test("check logs stay inside the checks directory for odd criterion ids", () => {
	const dir = tempDir();
	const loop = createLoop("fix it", { checks: ["true"], now: NOW });
	const odd = loopCheckLogPath(dir, loop.shortId, "../../escape");
	assert.ok(odd.startsWith(loopChecksDir(dir, loop.shortId)));
	assert.match(odd, /\.log$/);
	assert.notEqual(loopCheckLogPath(dir, loop.shortId, "../a"), loopCheckLogPath(dir, loop.shortId, "../b"));
});

test("runLoopChecks runs, logs, and caches by tree fingerprint", async () => {
	const dir = tempDir(true);
	const loop = createLoop("fix it", { checks: ["cat done.txt"], now: NOW });
	const [definition] = loop.criteria;

	const failingRun = await runLoopChecks(loop, { cwd: dir });
	assert.equal(failingRun.fingerprint === null, false);
	assert.deepEqual(failingRun.ran, [definition.id]);
	assert.deepEqual(failingRun.skipped, []);
	assert.equal(failingRun.allDone, false);
	assert.equal(failingRun.criteria[0].met, false);
	assert.match(failingRun.criteria[0].lastCheck?.tail ?? "", /No such file/);

	const logPath = loopCheckLogPath(dir, loop.shortId, definition.id);
	assert.ok(existsSync(logPath));
	assert.match(readFileSync(logPath, "utf8"), /exit: 1/);
	assert.deepEqual(readdirSync(loopChecksDir(dir, loop.shortId)), [`${definition.id}.log`]);

	writeFileSync(join(dir, "done.txt"), "done\n", "utf8");
	const passingLoop = { ...loop, criteria: failingRun.criteria };
	const passingRun = await runLoopChecks(passingLoop, { cwd: dir });
	assert.deepEqual(passingRun.ran, [definition.id]);
	assert.equal(passingRun.allDone, true);
	assert.equal(passingRun.criteria[0].met, true);

	const cachedRun = await runLoopChecks({ ...passingLoop, criteria: passingRun.criteria }, { cwd: dir });
	assert.deepEqual(cachedRun.ran, []);
	assert.deepEqual(cachedRun.skipped, [definition.id]);
	assert.equal(cachedRun.criteria[0].met, true);
	assert.equal(cachedRun.allDone, true);
});

test("runLoopChecks never caches outside a git repository", async () => {
	const dir = tempDir();
	const loop = createLoop("fix it", { checks: ["true"], now: NOW });
	const first = await runLoopChecks(loop, { cwd: dir, logs: false });
	assert.equal(first.fingerprint, null);
	assert.equal(first.ran.length, 1);

	const second = await runLoopChecks({ ...loop, criteria: first.criteria }, { cwd: dir, logs: false });
	assert.equal(second.fingerprint, null);
	assert.deepEqual(second.skipped, []);
	assert.equal(second.ran.length, 1);
});

test("runLoopChecks leaves judged criteria untouched", async () => {
	const dir = tempDir();
	mkdirSync(dir, { recursive: true });
	const loop = createLoop("fix it", { now: NOW });
	const judged: LoopCriterion = { id: "j1", text: "readable", kind: "judged", met: false };
	const report = await runLoopChecks({ ...loop, criteria: [judged] }, { cwd: dir, logs: false });
	assert.deepEqual(report.criteria, [judged]);
	assert.deepEqual(report.ran, []);
	assert.equal(report.allDone, false);
});

test("a runtime mirror in a subdirectory is not a working-tree change", async () => {
	const dir = tempDir(true);
	execFileSync("git", ["config", "core.excludesFile", "/dev/null"], { cwd: dir });
	writeFileSync(join(dir, "a.txt"), "a");
	const clean = await fingerprintTree(dir);

	mkdirSync(join(dir, "sub", CONFIG_DIR_NAME, "loop"), { recursive: true });
	writeFileSync(join(dir, "sub", CONFIG_DIR_NAME, "loop", "loop.json"), "{}\n");
	const withMirror = await fingerprintTree(dir);
	assert.equal(withMirror, clean);

	writeFileSync(join(dir, "sub", "real.txt"), "real\n");
	assert.notEqual(await fingerprintTree(dir), clean);
});

test("runLoopChecks reports progress for fingerprinting, each command, and cache skips", async () => {
	const dir = tempDir(true);
	const loop = createLoop("fix it", { checks: ["true", "true"], now: NOW });
	const seen: Array<{ completed: number; total: number; current?: string }> = [];
	const report = await runLoopChecks(loop, {
		cwd: dir,
		onProgress(progress) {
			seen.push({
				completed: progress.completed,
				total: progress.total,
				current: progress.current?.check,
			});
		},
	});
	assert.deepEqual(seen, [
		{ completed: 0, total: 2, current: undefined },
		{ completed: 0, total: 2, current: "true" },
		{ completed: 1, total: 2, current: undefined },
		{ completed: 1, total: 2, current: "true" },
		{ completed: 2, total: 2, current: undefined },
	]);

	const cached: typeof seen = [];
	await runLoopChecks({ ...loop, criteria: report.criteria }, {
		cwd: dir,
		onProgress(progress) {
			cached.push({
				completed: progress.completed,
				total: progress.total,
				current: progress.current?.check,
			});
		},
	});
	assert.deepEqual(cached, [
		{ completed: 0, total: 2, current: undefined },
		{ completed: 1, total: 2, current: undefined },
		{ completed: 2, total: 2, current: undefined },
	]);
});
