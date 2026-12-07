import assert from "node:assert/strict";
import test from "node:test";

import {
	baselineLabel,
	collectChangeset,
	detectVcs,
	isEmpty,
	MAX_INLINE_DIFF_BYTES,
	repoRoot,
	resolveBaseline,
	type Baseline,
	type Changeset,
	type ChangesetResult,
	type CommandResult,
	type Run,
} from "../extensions/review/changeset.ts";

interface Call {
	command: string;
	args: string[];
	cwd: string;
}

/**
 * Answers commands from a table keyed by `<command> <args…>`. Anything not in
 * the table fails, so a test also pins the exact command shapes.
 */
function recorder(table: Record<string, CommandResult>): { run: Run; calls: Call[] } {
	const calls: Call[] = [];
	const run: Run = async (command, args, cwd) => {
		calls.push({ command, args: [...args], cwd });
		const key = `${command} ${args.join(" ")}`;
		const hit = table[key];
		return hit ?? { code: 1, stdout: "", stderr: `unstubbed: ${key}` };
	};
	return { run, calls };
}

const SHA = "0123456789abcdef0123456789abcdef01234567";
const JJ_FORK = ["log", "-r", "fork_point(@ | trunk())", "-n", "1", "--no-graph", "-T", "commit_id"].join(" ");

function baseline(overrides: Partial<Baseline> = {}): Baseline {
	return { vcs: "jj", from: SHA, origin: "trunk", ...overrides };
}

function unwrap(result: ChangesetResult): Changeset {
	assert.ok("changeset" in result, "error" in result ? result.error : "no changeset");
	return (result as { changeset: Changeset }).changeset;
}

function changeset(overrides: Partial<Changeset> = {}): Changeset {
	return {
		baseline: baseline(),
		commits: "",
		stat: "",
		diff: "",
		diffBytes: 0,
		untracked: [],
		dirty: false,
		truncated: false,
		diffCommand: "",
		head: null,
		...overrides,
	};
}

test("detectVcs prefers jj in a colocated checkout", async () => {
	const { run } = recorder({
		"jj root": { code: 0, stdout: "/repo\n" },
		"git rev-parse --is-inside-work-tree": { code: 0, stdout: "true\n" },
	});
	assert.equal(await detectVcs(run, "/repo"), "jj");
});

test("detectVcs falls back to a git work tree", async () => {
	const { run } = recorder({
		"jj root": { code: 127, stdout: "", stderr: "jj: command not found" },
		"git rev-parse --is-inside-work-tree": { code: 0, stdout: "true\n" },
	});
	assert.equal(await detectVcs(run, "/repo"), "git");
});

test("detectVcs rejects a bare repository and a plain directory", async () => {
	const bare = recorder({ "git rev-parse --is-inside-work-tree": { code: 0, stdout: "false\n" } });
	assert.equal(await detectVcs(bare.run, "/repo"), null);
	const outside = recorder({});
	assert.equal(await detectVcs(outside.run, "/tmp"), null);
});

test("repoRoot reports the top level, or null when the probe fails", async () => {
	const jj = recorder({ "jj root": { code: 0, stdout: "/repo\n" } });
	assert.equal(await repoRoot(jj.run, "/repo/sub", "jj"), "/repo");
	const git = recorder({ "git rev-parse --show-toplevel": { code: 0, stdout: "/repo\n" } });
	assert.equal(await repoRoot(git.run, "/repo/sub", "git"), "/repo");
	const broken = recorder({});
	assert.equal(await repoRoot(broken.run, "/repo", "git"), null);
});

test("an explicit ref resolves to a commit id under jj", async () => {
	const { run, calls } = recorder({ [`jj log -r main -n 1 --no-graph -T commit_id`]: { code: 0, stdout: `${SHA}\n` } });
	const result = await resolveBaseline(run, "/repo", "jj", "main");
	assert.deepEqual(result, { baseline: { vcs: "jj", from: SHA, ref: "main", origin: "explicit" } });
	assert.equal(calls.length, 1);
});

test("an explicit ref that does not exist is reported, with jj's own reason", async () => {
	const { run } = recorder({
		[`jj log -r nope -n 1 --no-graph -T commit_id`]: { code: 1, stdout: "", stderr: "Error: Revision `nope` doesn't exist\nCaused by: …\n" },
	});
	const result = await resolveBaseline(run, "/repo", "jj", "nope");
	assert.ok("error" in result);
	assert.match(result.error, /no revision "nope"/);
	assert.match(result.error, /Revision `nope` doesn't exist/);
});

test("an explicit ref is validated as a commit under git", async () => {
	const { run, calls } = recorder({ [`git rev-parse --verify --quiet main^{commit}`]: { code: 0, stdout: `${SHA}\n` } });
	const result = await resolveBaseline(run, "/repo", "git", "main");
	assert.deepEqual(result, { baseline: { vcs: "git", from: SHA, ref: "main", origin: "explicit" } });
	assert.deepEqual(calls[0]?.args, ["rev-parse", "--verify", "--quiet", "main^{commit}"]);
});

test("a ref with shell syntax stays one argv element", async () => {
	const ref = "main; rm -rf /tmp/review";
	const { run, calls } = recorder({ [`git rev-parse --verify --quiet ${ref}^{commit}`]: { code: 1, stdout: "" } });
	await resolveBaseline(run, "/repo", "git", ref);
	assert.deepEqual(calls[0]?.args, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
});

test("an unknown git ref is reported", async () => {
	const { run } = recorder({ [`git rev-parse --verify --quiet nope^{commit}`]: { code: 1, stdout: "" } });
	const result = await resolveBaseline(run, "/repo", "git", "nope");
	assert.ok("error" in result);
	assert.match(result.error, /no revision "nope"/);
});

test("the jj default baseline is the trunk fork point", async () => {
	const { run, calls } = recorder({ [`jj ${JJ_FORK}`]: { code: 0, stdout: `${SHA}\n` } });
	const result = await resolveBaseline(run, "/repo", "jj");
	assert.deepEqual(result, { baseline: { vcs: "jj", from: SHA, origin: "trunk" } });
	assert.equal(calls[0]?.command, "jj");
});

test("a jj repository without trunk reviews uncommitted work", async () => {
	const zeros = recorder({ [`jj ${JJ_FORK}`]: { code: 0, stdout: `${"0".repeat(40)}\n` } });
	assert.deepEqual(await resolveBaseline(zeros.run, "/repo", "jj"), {
		baseline: { vcs: "jj", from: "@-", origin: "parent" },
	});
	const missing = recorder({});
	assert.deepEqual(await resolveBaseline(missing.run, "/repo", "jj"), {
		baseline: { vcs: "jj", from: "@-", origin: "parent" },
	});
});

test("a git repository with no commits has nothing to review", async () => {
	const { run } = recorder({ "git rev-parse --verify --quiet HEAD": { code: 1, stdout: "" } });
	const result = await resolveBaseline(run, "/repo", "git");
	assert.ok("error" in result);
	assert.match(result.error, /no commits yet/);
});

test("the git default baseline is the merge base with origin/HEAD", async () => {
	const { run } = recorder({
		"git rev-parse --verify --quiet HEAD": { code: 0, stdout: "head123\n" },
		"git symbolic-ref --short refs/remotes/origin/HEAD": { code: 0, stdout: "origin/main\n" },
		"git merge-base HEAD origin/main": { code: 0, stdout: `${SHA}\n` },
	});
	assert.deepEqual(await resolveBaseline(run, "/repo", "git"), {
		baseline: { vcs: "git", from: SHA, origin: "trunk" },
	});
});

test("git falls back to HEAD without a default remote branch or merge base", async () => {
	const noOrigin = recorder({
		"git rev-parse --verify --quiet HEAD": { code: 0, stdout: "head123\n" },
	});
	assert.deepEqual(await resolveBaseline(noOrigin.run, "/repo", "git"), {
		baseline: { vcs: "git", from: "HEAD", origin: "head" },
	});
	const unrelated = recorder({
		"git rev-parse --verify --quiet HEAD": { code: 0, stdout: "head123\n" },
		"git symbolic-ref --short refs/remotes/origin/HEAD": { code: 0, stdout: "origin/main\n" },
	});
	assert.deepEqual(await resolveBaseline(unrelated.run, "/repo", "git"), {
		baseline: { vcs: "git", from: "HEAD", origin: "head" },
	});
});

test("collectChangeset asks jj for the range, and never for untracked files", async () => {
	const from = SHA;
	const { run, calls } = recorder({
		[`jj log -r (${from}..@) ~ root() --no-graph -T ${'commit_id.short() ++ " " ++ description.first_line() ++ "\\n"'}`]: {
			code: 0,
			stdout: "abc1234 add the thing\n",
		},
		[`jj diff --from ${from} --git`]: { code: 0, stdout: "diff --git a/x b/x\n" },
		[`jj diff --from ${from} --stat`]: { code: 0, stdout: " x | 1 +\n" },
		"jj log -r @ --no-graph -T commit_id": { code: 0, stdout: `${SHA}\n` },
	});
	const result = unwrap(await collectChangeset(run, "/repo", baseline({ from })));
	assert.equal(result.head, SHA);
	assert.equal(result.commits, "abc1234 add the thing");
	assert.equal(result.stat, "x | 1 +");
	assert.equal(result.diff, "diff --git a/x b/x\n");
	assert.deepEqual(result.untracked, []);
	assert.equal(result.truncated, false);
	assert.equal(result.diffCommand, `jj diff --from ${from}`);
	assert.ok(!calls.some((call) => call.args.includes("ls-files")));
});

test("an undescribed jj commit is labelled rather than left blank", async () => {
	const from = SHA;
	const { run } = recorder({
		[`jj log -r (${from}..@) ~ root() --no-graph -T ${'commit_id.short() ++ " " ++ description.first_line() ++ "\\n"'}`]: {
			code: 0,
			stdout: "abc1234 add the thing\ndef5678 \n",
		},
		[`jj diff --from ${from} --git`]: { code: 0, stdout: "diff --git a/x b/x\n" },
		[`jj diff --from ${from} --stat`]: { code: 0, stdout: " x | 1 +\n" },
	});
	const result = unwrap(await collectChangeset(run, "/repo", baseline({ from })));
	assert.equal(result.commits, "abc1234 add the thing\ndef5678 (no description)");
});

test("collectChangeset asks git for the range plus the untracked list", async () => {
	const from = SHA;
	const { run, calls } = recorder({
		[`git log --oneline --no-decorate ${from}..HEAD`]: { code: 0, stdout: "abc1234 add the thing\n" },
		[`git diff --no-ext-diff --find-renames ${from}`]: { code: 0, stdout: "diff --git a/x b/x\n" },
		[`git diff --no-ext-diff --stat ${from}`]: { code: 0, stdout: " x | 1 +\n" },
		"git ls-files --others --exclude-standard": { code: 0, stdout: "new.md\n\ndir/other.ts\n" },
		"git status --porcelain=v1 --untracked-files=all": { code: 0, stdout: "?? new.md\n M x\n" },
		"git rev-parse HEAD": { code: 0, stdout: "headrev\n" },
	});
	const result = unwrap(await collectChangeset(run, "/repo", baseline({ vcs: "git", from })));
	assert.equal(result.head, "headrev");
	assert.deepEqual(result.untracked, ["new.md", "dir/other.ts"]);
	assert.equal(result.dirty, true, "the diff includes work no commit names");
	assert.equal(result.diffCommand, `git diff ${from}`);
	assert.deepEqual(calls[1]?.args, ["diff", "--no-ext-diff", "--find-renames", from]);
});

test("a clean git tree is not dirty, and a failed status degrades to dirty", async () => {
	const from = SHA;
	const clean = recorder({
		[`git log --oneline --no-decorate ${from}..HEAD`]: { code: 0, stdout: "abc1234 add the thing\n" },
		[`git diff --no-ext-diff --find-renames ${from}`]: { code: 0, stdout: "diff --git a/x b/x\n" },
		[`git diff --no-ext-diff --stat ${from}`]: { code: 0, stdout: " x | 1 +\n" },
		"git ls-files --others --exclude-standard": { code: 0, stdout: "" },
		"git status --porcelain=v1 --untracked-files=all": { code: 0, stdout: "" },
		"git rev-parse HEAD": { code: 0, stdout: "headrev\n" },
	});
	assert.equal(unwrap(await collectChangeset(clean.run, "/repo", baseline({ vcs: "git", from }))).dirty, false);

	const broken = recorder({
		[`git log --oneline --no-decorate ${from}..HEAD`]: { code: 0, stdout: "abc1234 add the thing\n" },
		[`git diff --no-ext-diff --find-renames ${from}`]: { code: 0, stdout: "diff --git a/x b/x\n" },
		[`git diff --no-ext-diff --stat ${from}`]: { code: 0, stdout: " x | 1 +\n" },
		"git ls-files --others --exclude-standard": { code: 0, stdout: "" },
		"git status --porcelain=v1 --untracked-files=all": { code: 1, stdout: "", stderr: "index is locked" },
		"git rev-parse HEAD": { code: 0, stdout: "headrev\n" },
	});
	// The probe only decides the anchor, and untracked files come from ls-files,
	// so a failed status must not lose the review.
	const result = await collectChangeset(broken.run, "/repo", baseline({ vcs: "git", from }));
	assert.equal(unwrap(result).dirty, true);
});

test("a failed diff is an error, not an empty change set", async () => {
	const { run } = recorder({});
	const result = await collectChangeset(run, "/repo", baseline({ vcs: "git", from: SHA }));
	assert.ok("error" in result);
	assert.match(result.error, /the diff failed/);
});

test("a diff that timed out is a failure, not a partial change set", async () => {
	const from = SHA;
	// `vcsRun` reports a killed probe as exit 1, so this is the shape the review
	// actually sees when the 30s probe timeout fires.
	const { run } = recorder({
		[`git log --oneline --no-decorate ${from}..HEAD`]: { code: 0, stdout: "abc\n" },
		[`git diff --no-ext-diff --find-renames ${from}`]: { code: 1, stdout: "", stderr: "killed" },
	});
	const result = await collectChangeset(run, "/repo", baseline({ vcs: "git", from }));
	assert.ok("error" in result);
	assert.match(result.error, /the diff failed/);
});

test("truncation is a byte measurement at the inline limit", async () => {
	const atLimit = recorder({
		[`jj diff --from ${SHA} --git`]: { code: 0, stdout: "a".repeat(MAX_INLINE_DIFF_BYTES) },
		[`jj diff --from ${SHA} --stat`]: { code: 0, stdout: " x | 1 +\n" },
	});
	const exact = unwrap(await collectChangeset(atLimit.run, "/repo", baseline({ from: SHA })));
	assert.equal(exact.diffBytes, MAX_INLINE_DIFF_BYTES);
	assert.equal(exact.truncated, false);

	const overLimit = recorder({
		[`jj diff --from ${SHA} --git`]: { code: 0, stdout: `${"a".repeat(MAX_INLINE_DIFF_BYTES)}b` },
		[`jj diff --from ${SHA} --stat`]: { code: 0, stdout: " x | 1 +\n" },
	});
	const over = unwrap(await collectChangeset(overLimit.run, "/repo", baseline({ from: SHA })));
	assert.equal(over.truncated, true);
});

test("multibyte output counts bytes, not characters", async () => {
	const { run } = recorder({
		[`jj diff --from ${SHA} --git`]: { code: 0, stdout: "é".repeat(MAX_INLINE_DIFF_BYTES / 2 + 1) },
		[`jj diff --from ${SHA} --stat`]: { code: 0, stdout: " x | 1 +\n" },
	});
	const result = unwrap(await collectChangeset(run, "/repo", baseline({ from: SHA })));
	assert.equal(result.truncated, true);
});

test("isEmpty ignores whitespace but not untracked paths", () => {
	assert.equal(isEmpty(changeset()), true);
	assert.equal(isEmpty(changeset({ diff: " \n" })), true);
	assert.equal(isEmpty(changeset({ diff: "x" })), false);
	assert.equal(isEmpty(changeset({ commits: "abc1234 x" })), false);
	assert.equal(isEmpty(changeset({ untracked: ["new.md"] })), false);
});

test("baselineLabel names the origin of the baseline", () => {
	assert.equal(baselineLabel(baseline({ origin: "trunk" })), "the fork point with `trunk()` (0123456789ab)");
	assert.equal(
		baselineLabel(baseline({ vcs: "git", origin: "trunk" })),
		"the merge base with `origin/HEAD` (0123456789ab)",
	);
	assert.equal(baselineLabel(baseline({ origin: "parent", from: "@-" })), "the parent of `@` (uncommitted changes only)");
	assert.equal(baselineLabel(baseline({ vcs: "git", origin: "head", from: "HEAD" })), "`HEAD` (uncommitted changes only)");
	assert.equal(baselineLabel(baseline({ origin: "explicit", from: SHA, ref: "main" })), "`main` (0123456789ab)");
	assert.equal(baselineLabel(baseline({ origin: "explicit", from: SHA, ref: SHA })), "`0123456789ab`");
});

test("a failed untracked listing refuses rather than reviewing an incomplete set", async () => {
	const from = SHA;
	const run = recorder({
		[`git log --oneline --no-decorate ${from}..HEAD`]: { code: 0, stdout: "abc1234 add the thing\n" },
		[`git diff --no-ext-diff --find-renames ${from}`]: { code: 0, stdout: "diff --git a/x b/x\n" },
		[`git diff --no-ext-diff --stat ${from}`]: { code: 0, stdout: " x | 1 +\n" },
		"git ls-files --others --exclude-standard": { code: 1, stdout: "", stderr: "fatal: not a git repository" },
	});
	const result = await collectChangeset(run.run, "/repo", baseline({ vcs: "git", from }));
	assert.ok("error" in result);
	assert.match(result.error, /untracked-file listing failed/);
});
