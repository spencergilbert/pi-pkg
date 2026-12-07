/**
 * Review — change set collection
 *
 * The unit of review is a range: everything between a baseline revision and the
 * working copy. This module turns a range into text for both git and jj, so the
 * command surface and the prompt cannot disagree about what the reviewer is
 * looking at:
 *
 *   detectVcs → repoRoot → resolveBaseline → collectChangeset
 *
 * Every function takes a `Run` instead of calling `pi.exec`, so the pipeline is
 * testable against canned command output. Nothing here builds a shell string:
 * revisions travel as single argv entries, so a ref cannot become a command.
 *
 * Baseline policy: an explicit revision wins; otherwise the fork point with the
 * repository's trunk, falling back to `HEAD` (git) or the parent of `@` (jj),
 * which reviews uncommitted work only. jj snapshots the working copy on every
 * command, so untracked files are already in its diff; git needs them listed
 * separately, because `git diff` cannot see them.
 *
 * Truncation follows Pi's own policy, which is not to truncate here. `diff` is
 * always whole, and `truncated` only decides inline-vs-file: above
 * `MAX_INLINE_DIFF_BYTES` the diff is written to a patch file and the prompt
 * points at it, where `read` applies its usual 2000-line / 50 KB limit with
 * `offset=` continuation and `grep` can find one file's hunk without paging. The
 * inline threshold is a token budget (~120 KB ≈ 35k tokens), not a second
 * truncation policy, and it exists because prompt text is not a tool result.
 * `diffCommand` is for the human: the reviewer has no shell.
 */

export type Vcs = "jj" | "git";

export interface CommandResult {
	code: number;
	stdout: string;
	stderr?: string;
}

/**
 * Runs one command in `cwd`. Must not throw for a non-zero exit: the exit code
 * carries the failure, and every probe below distinguishes failed from empty.
 */
export type Run = (command: string, args: string[], cwd: string) => Promise<CommandResult>;

export interface Baseline {
	vcs: Vcs;
	/** What to diff from: a commit id, or `@-` / `HEAD` for uncommitted work. */
	from: string;
	/** What the user typed, when the baseline came from an argument. */
	ref?: string;
	origin: "explicit" | "review" | "trunk" | "parent" | "head";
}

export type BaselineResolution = { baseline: Baseline } | { error: string };

export interface Changeset {
	baseline: Baseline;
	/** One line per commit in the range, oldest last. */
	commits: string;
	/** Diffstat, the stand-in for an inlined diff that is too large. */
	stat: string;
	/** The whole diff. Never truncated here. */
	diff: string;
	diffBytes: number;
	/** Paths git cannot diff. Always empty for jj, which snapshots them. */
	untracked: string[];
	/**
	 * The range included uncommitted work, which the reviewed tip does not name.
	 * Always false for jj: its working-copy commit snapshots the files, so the
	 * tip a review prints already contains them.
	 */
	dirty: boolean;
	truncated: boolean;
	/** Reproduces the diff for a human; the reviewer has no shell. */
	diffCommand: string;
	/** The reviewed tip, when the VCS can name it. jj names the working copy. */
	head: string | null;
}

/**
 * Above this the renderer shows `stat` and a file path instead of the diff.
 * Sized against the OS, not taste: the whole prompt travels as one argv entry,
 * and Linux caps a single argument at `MAX_ARG_STRLEN` (131,072 bytes). The
 * rubric, spec cap, commit list, and provenance have to fit in the remainder.
 */
export const MAX_INLINE_DIFF_BYTES = 64_000;

const JJ_COMMITS_TEMPLATE = 'commit_id.short() ++ " " ++ description.first_line() ++ "\\n"';
const JJ_ROOT_COMMIT = /^0+$/;

export async function detectVcs(run: Run, cwd: string): Promise<Vcs | null> {
	const jj = await run("jj", ["root"], cwd);
	if (jj.code === 0 && jj.stdout.trim()) return "jj";
	const git = await run("git", ["rev-parse", "--is-inside-work-tree"], cwd);
	return git.code === 0 && git.stdout.trim() === "true" ? "git" : null;
}

export async function repoRoot(run: Run, cwd: string, vcs: Vcs): Promise<string | null> {
	const result = await run(vcs, vcs === "jj" ? ["root"] : ["rev-parse", "--show-toplevel"], cwd);
	return result.code === 0 ? result.stdout.trim() || null : null;
}

async function text(run: Run, command: string, args: string[], cwd: string): Promise<string | null> {
	const result = await run(command, args, cwd);
	if (result.code !== 0) return null;
	const out = result.stdout.trim();
	return out || null;
}

/** First line of a failed command's stderr, for an error the human can act on. */
function failure(result: CommandResult): string | null {
	const line = result.stderr?.split("\n").map((value) => value.trim()).find(Boolean);
	return line ?? null;
}

async function resolveExplicit(run: Run, root: string, vcs: Vcs, ref: string): Promise<BaselineResolution> {
	if (vcs === "jj") {
		const result = await run("jj", ["log", "-r", ref, "-n", "1", "--no-graph", "-T", "commit_id"], root);
		const from = result.code === 0 ? result.stdout.trim() : "";
		if (!from) {
			return { error: `no revision ${JSON.stringify(ref)}${failure(result) ? `: ${failure(result)}` : ""}` };
		}
		return { baseline: { vcs, from, ref, origin: "explicit" } };
	}
	const result = await run("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], root);
	const from = result.code === 0 ? result.stdout.trim() : "";
	if (!from) return { error: `no revision ${JSON.stringify(ref)} in this repository` };
	return { baseline: { vcs, from, ref, origin: "explicit" } };
}

export async function resolveBaseline(
	run: Run,
	root: string,
	vcs: Vcs,
	explicit?: string,
): Promise<BaselineResolution> {
	if (explicit) return resolveExplicit(run, root, vcs, explicit);

	if (vcs === "jj") {
		const fork = await text(
			run,
			"jj",
			["log", "-r", "fork_point(@ | trunk())", "-n", "1", "--no-graph", "-T", "commit_id"],
			root,
		);
		// The root commit means "no trunk descendants", not a usable range.
		if (fork && !JJ_ROOT_COMMIT.test(fork)) return { baseline: { vcs, from: fork, origin: "trunk" } };
		return { baseline: { vcs, from: "@-", origin: "parent" } };
	}

	const head = await text(run, "git", ["rev-parse", "--verify", "--quiet", "HEAD"], root);
	if (!head) return { error: "this repository has no commits yet, so there is no change set to review" };

	const remoteHead = await text(run, "git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], root);
	if (remoteHead) {
		const mergeBase = await text(run, "git", ["merge-base", "HEAD", remoteHead], root);
		if (mergeBase) return { baseline: { vcs, from: mergeBase, origin: "trunk" } };
	}
	return { baseline: { vcs, from: "HEAD", origin: "head" } };
}

export function shortRevision(revision: string): string {
	return revision.length > 12 ? revision.slice(0, 12) : revision;
}

const short = shortRevision;

/** Human label for the baseline, used in the prompt and the notification. */
export function baselineLabel(baseline: Baseline): string {
	switch (baseline.origin) {
		case "review":
			return `the last review (${short(baseline.from)})`;
		case "explicit":
			return baseline.ref && baseline.ref !== baseline.from
				? `\`${baseline.ref}\` (${short(baseline.from)})`
				: `\`${short(baseline.from)}\``;
		case "trunk":
			return baseline.vcs === "jj"
				? `the fork point with \`trunk()\` (${short(baseline.from)})`
				: `the merge base with \`origin/HEAD\` (${short(baseline.from)})`;
		case "parent":
			return "the parent of `@` (uncommitted changes only)";
		case "head":
			return "`HEAD` (uncommitted changes only)";
	}
}

/**
 * jj omits a description rather than writing an empty one, which leaves the
 * working-copy commit as a bare id. Say so instead of printing trailing space.
 */
function normalizeCommits(raw: string, jj: boolean): string {
	if (!jj) return raw;
	return raw
		.split("\n")
		.filter(Boolean)
		.map((line) => {
			const [id = "", ...rest] = line.trim().split(" ");
			const description = rest.join(" ").trim();
			return description ? `${id} ${description}` : `${id} (no description)`;
		})
		.join("\n");
}

function failureText(result: CommandResult): string {
	const line = result.stderr?.split("\n").map((value) => value.trim()).find(Boolean);
	return line ?? `exited ${result.code}`;
}

/**
 * Gather the range. A failed or killed diff is an error, not an empty change
 * set: `pi.exec` resolves a SIGTERM'd process with code 0, so without this check
 * a timed-out diff would be reported as "nothing changed" — or worse, inlined as
 * if it were the whole change.
 */
export async function collectChangeset(run: Run, root: string, baseline: Baseline): Promise<ChangesetResult> {
	const { vcs, from } = baseline;
	const jj = vcs === "jj";

	const commits = normalizeCommits(
		(await text(
			run,
			vcs,
			jj
				? ["log", "-r", `(${from}..@) ~ root()`, "--no-graph", "-T", JJ_COMMITS_TEMPLATE]
				: ["log", "--oneline", "--no-decorate", `${from}..HEAD`],
			root,
		)) ?? "",
		jj,
	);

	const diffResult = await run(
		vcs,
		jj ? ["diff", "--from", from, "--git"] : ["diff", "--no-ext-diff", "--find-renames", from],
		root,
	);
	if (diffResult.code !== 0) return { error: `the diff failed: ${failureText(diffResult)}` };
	const statResult = await run(
		vcs,
		jj ? ["diff", "--from", from, "--stat"] : ["diff", "--no-ext-diff", "--stat", from],
		root,
	);
	if (statResult.code !== 0) return { error: `the diffstat failed: ${failureText(statResult)}` };
	const diff = diffResult.stdout;
	const stat = statResult.stdout;

	// Untracked code is part of the change set, so a failed listing is an error:
	// silently reviewing without it would report a complete review of a set that
	// is missing files nobody read.
	let untracked: string[] = [];
	if (!jj) {
		const listed = await run("git", ["ls-files", "--others", "--exclude-standard"], root);
		// Empty output is a clean tree, not a failure; only a non-zero exit is.
		if (listed.code !== 0) {
			return { error: `the untracked-file listing failed: ${failureText(listed)}; the change set would be incomplete` };
		}
		untracked = listed.stdout.split("\n").filter(Boolean);
	}

	// `git diff <from>` compares the baseline with the working tree, so the
	// reviewed text can include work no commit names. Record whether it did:
	// `--since-last` anchors on a commit, and re-reading the same uncommitted
	// work on the next run is the whole failure this flag has to avoid.
	let dirty = false;
	if (!jj) {
		const status = await run("git", ["status", "--porcelain=v1", "--untracked-files=all"], root);
		// Status only decides the anchor, and unknown is reported as dirty: a
		// failed probe (unreadable untracked directory, a huge tree past the
		// timeout) must not lose a review that has everything else it needs.
		dirty = status.code !== 0 || status.stdout.trim() !== "";
	}

	const head = await text(
		run,
		vcs,
		jj ? ["log", "-r", "@", "--no-graph", "-T", "commit_id"] : ["rev-parse", "HEAD"],
		root,
	);

	const diffBytes = Buffer.byteLength(diff, "utf8");
	return {
		changeset: {
			baseline,
			commits,
			stat: stat.trim(),
			diff,
			diffBytes,
			untracked,
			dirty,
			truncated: diffBytes > MAX_INLINE_DIFF_BYTES,
			diffCommand: jj ? `jj diff --from ${from}` : `git diff ${from}`,
			head,
		},
	};
}

export type ChangesetResult = { changeset: Changeset } | { error: string };

/** Nothing changed between the baseline and the working copy. */
export function isEmpty(changeset: Changeset): boolean {
	return !changeset.diff.trim() && !changeset.commits.trim() && changeset.untracked.length === 0;
}
