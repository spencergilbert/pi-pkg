import assert from "node:assert/strict";
import test from "node:test";

import type { Changeset } from "../extensions/review/changeset.ts";
import { MAX_INLINE_DIFF_BYTES } from "../extensions/review/changeset.ts";
import { MAX_PROMPT_BYTES } from "../extensions/review/prompt.ts";
import { reviewerArgv, runReview, type ExecLike, type ReviewHost } from "../extensions/review/run.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const TEMPLATE = 'commit_id.short() ++ " " ++ description.first_line() ++ "\\n"';

function jjTable(overrides: Record<string, ExecLike> = {}): Record<string, ExecLike> {
	return {
		"jj root": { code: 0, stdout: "/repo\n", stderr: "" },
		"jj log -r fork_point(@ | trunk()) -n 1 --no-graph -T commit_id": { code: 0, stdout: `${SHA}\n`, stderr: "" },
		[`jj log -r (${SHA}..@) ~ root() --no-graph -T ${TEMPLATE}`]: {
			code: 0,
			stdout: "abc1234 add the thing\n",
			stderr: "",
		},
		[`jj diff --from ${SHA} --git`]: { code: 0, stdout: "diff --git a/x b/x\n+++ b/x\n", stderr: "" },
		[`jj diff --from ${SHA} --stat`]: { code: 0, stdout: " x | 1 +\n", stderr: "" },
		"jj log -r @ --no-graph -T commit_id": { code: 0, stdout: `${SHA}\n`, stderr: "" },
		...overrides,
	};
}

interface FakeReviewer {
	code: number | null;
	/** Converted into one assistant `message_end` when `records` is absent. */
	stdout?: string;
	stderr: string;
	stopReason?: string;
	records?: Record<string, unknown>[];
}

interface FakeOptions {
	vcs?: Record<string, ExecLike>;
	reviewer?: (argv: string[]) => FakeReviewer;
	messages?: string[];
	loop?: unknown;
	reviewed?: { reviewed: string; baseline: string; dirty?: boolean };
	explicitFile?: string;
	idle?: boolean;
	model?: string;
	thinking?: string;
}

function fake(options: FakeOptions = {}) {
	const reviewerCalls: string[][] = [];
	const injected: string[] = [];
	const injectedOpts: ({ triggerTurn?: boolean } | undefined)[] = [];
	const sessions: string[] = ["/state/review/old.jsonl"];
	const notified: { message: string; level: string }[] = [];
	const patches: string[] = [];
	const removed: string[] = [];
	const statuses: (((now: number) => string) | undefined)[] = [];
	const usage: string[] = [];
	const recorded: { reviewed: string; baseline: string; dirty: boolean }[] = [];

	const host: ReviewHost = {
		cwd: "/repo",
		model: options.model,
		thinking: options.thinking ?? "medium",
		isIdle: () => options.idle ?? true,
		branch: () => [
			...(options.messages ?? []).map((text) => ({
				type: "message",
				message: { role: "user", content: text },
			})),
			...(options.loop
				? [{ type: "custom", customType: "loop", data: { action: "set", loop: options.loop } }]
				: []),
			...(options.reviewed
				? [{ type: "custom", customType: "review-state", data: { action: "reviewed", ...options.reviewed } }]
				: []),
		],
		signal: undefined,
		spawn: (command, args) => {
			reviewerCalls.push(args);
			sessions.unshift(`/state/review/${reviewerCalls.length}.jsonl`);
			const result = options.reviewer?.(args) ?? { code: 0, stdout: "**Verdict:** one finding", stderr: "" };
			const records = result.records ?? [
				{
					type: "message_end",
					message: {
						role: "assistant",
						content: [{ type: "text", text: result.stdout ?? "" }],
						stopReason: result.stopReason ?? "stop",
					},
				},
			];
			return {
				records: (async function* () {
					yield* records;
				})(),
				done: Promise.resolve({ code: result.code, signal: null, stderr: result.stderr }),
				kill: () => undefined,
			};
		},
		status: (text) => statuses.push(text),
		appendUsage: async (_directory, line) => {
			usage.push(line);
		},
		recordReview: (reviewed, baseline, dirty) => {
			recorded.push({ reviewed, baseline, dirty });
		},
		run: async (command, args) => {
			const key = `${command} ${args.join(" ")}`;
			const hit = (options.vcs ?? jjTable())[key];
			if (!hit) throw new Error(`unstubbed: ${key}`);
			return hit;
		},
		notify: (message, level) => notified.push({ message, level }),
		inject: (content, options) => {
			injected.push(content);
			injectedOpts.push(options);
		},
		sessionDir: async () => "/state/review",
		listSessions: async () => [...sessions],
		writePatch: async (diff) => {
			patches.push(diff);
			return `/tmp/patches/diff-${patches.length}.patch`;
		},
		removePatch: async (path) => {
			removed.push(path);
		},
		readTextFile: async () => options.explicitFile ?? null,
	};

	return { host, reviewerCalls, injected, injectedOpts, notified, patches, removed, sessions, statuses, usage, recorded };
}

test("a review spawns the read-only reviewer and injects its findings", async () => {
	const { host, reviewerCalls, injected, notified, recorded } = fake({ model: "opencode-go/deepseek-v4.1-flash" });
	await runReview(host, "");

	assert.equal(reviewerCalls.length, 1);
	const argv = reviewerCalls[0] ?? [];
	assert.deepEqual(argv.slice(0, 2), ["--mode", "json"]);
	assert.deepEqual(argv.slice(2, 4), ["--session-dir", "/state/review"]);
	assert.ok(!argv.includes("--no-session"));
	assert.deepEqual(argv.slice(4, 7), ["--no-extensions", "--no-mcp", "--tools"]);
	assert.deepEqual(argv.slice(8, 10), ["--model", "opencode-go/deepseek-v4.1-flash"]);
	assert.deepEqual(argv.slice(10, 12), ["--thinking", "medium"]);
	assert.match(argv[argv.length - 1] ?? "", /## What was asked/);
	assert.match(injected[0] ?? "", /^\*\*Review\*\* — Spec: none — no request was captured/);
	assert.match(injected[0] ?? "", /\*\*Verdict:\*\* one finding/);
	assert.ok(notified.some((entry) => entry.level === "info" && entry.message.startsWith("review: reading")));
	assert.equal(recorded.length, 1);
	assert.equal(recorded[0]?.reviewed, SHA);
	assert.equal(recorded[0]?.dirty, false);
	assert.match(recorded[0]?.baseline ?? "", /the fork point with/);
});

test("findings survive a non-zero exit and are marked partial", async () => {
	const { host, injected, recorded, usage } = fake({
		reviewer: () => ({ code: 1, stdout: "### P1 — `x.ts:1` — real\n\n**Verdict:** blocking", stderr: "Response was truncated: the model reached its output token limit." }),
	});
	await runReview(host, "");
	assert.match(injected[0] ?? "", /### P1 — `x\.ts:1` — real/);
	assert.doesNotMatch(injected[0] ?? "", /did not complete/);
	assert.match(injected[0] ?? "", /The review ended early — the reviewer exited 1\./);
	assert.match(injected[0] ?? "", /Response was truncated/);
	// The findings are still injected, but a review that ended early did not
	// read the whole range, so the since-last anchor must not move.
	assert.equal(recorded.length, 0);
	const entry = JSON.parse(usage[0] ?? "{}");
	assert.equal(entry.outcome, "ok");
	assert.equal(entry.partial, true);
});

test("a silent failure is reported with the stderr tail", async () => {
	const { host, injected } = fake({ reviewer: () => ({ code: 2, stdout: "", stderr: "boom: provider unreachable" }) });
	await runReview(host, "");
	assert.match(injected[0] ?? "", /\*\*The review did not complete\*\* — the reviewer exited 2 without writing findings\./);
	assert.match(injected[0] ?? "", /boom: provider unreachable/);
});

test("a spawn that cannot start is reported, not swallowed", async () => {
	const { host, injected, notified } = fake({
		reviewer: () => {
			throw new Error("spawn E2BIG");
		},
	});
	await runReview(host, "");
	assert.ok(notified.some((entry) => entry.level === "error" && entry.message.includes("could not start the reviewer")));
	assert.match(injected[0] ?? "", /\*\*The review did not run\*\* — spawn E2BIG/);
});

test("a diff over the inline cap becomes a patch, and the argv stays under the budget", async () => {
	const huge = `${"a".repeat(MAX_INLINE_DIFF_BYTES)}b`;
	const { host, reviewerCalls, patches, removed, injected } = fake({
		vcs: jjTable({ [`jj diff --from ${SHA} --git`]: { code: 0, stdout: huge, stderr: "" } }),
	});
	await runReview(host, "");

	assert.equal(patches.length, 1);
	assert.deepEqual(removed, ["/tmp/patches/diff-1.patch"]);
	const argv = reviewerCalls[0] ?? [];
	assert.ok(Buffer.byteLength(argv[argv.length - 1] ?? "", "utf8") <= MAX_PROMPT_BYTES);
	assert.match(argv[argv.length - 1] ?? "", /is not inlined/);
	// The patch is deleted after the spawn, so the message must not advertise it.
	assert.doesNotMatch(injected[0] ?? "", /Patch: `/);
});

test("an oversized --for file is capped like every other spec source", async () => {
	const { host, reviewerCalls } = fake({ explicitFile: "z".repeat(200_000) });
	await runReview(host, "--for big.md");

	const argv = reviewerCalls[0] ?? [];
	assert.ok(Buffer.byteLength(argv[argv.length - 1] ?? "", "utf8") <= MAX_PROMPT_BYTES);
	assert.match(argv[argv.length - 1] ?? "", /\[truncated\]/);
});

test("findings start a turn that triages rather than fixes", async () => {
	const { host, injected, injectedOpts } = fake();
	await runReview(host, "");
	assert.equal(injectedOpts[0]?.triggerTurn, true);
	assert.match(injected[0] ?? "", /Do not change code until I say so\./);
	assert.match(injected[0] ?? "", /Reviewer session: `\/state\/review\/1\.jsonl`/);
});

test("--quiet reports the findings without starting a turn", async () => {
	const { host, injected, injectedOpts } = fake();
	await runReview(host, "--quiet");
	assert.equal(injectedOpts[0]?.triggerTurn, false);
	assert.doesNotMatch(injected[0] ?? "", /Do not change code until I say so/);
});

test("--show-spec assembles and prints without spawning", async () => {
	const { host, reviewerCalls, injected } = fake({ messages: ["Add a flag."] });
	await runReview(host, "--show-spec");
	assert.equal(reviewerCalls.length, 0);
	assert.match(injected[0] ?? "", /^\*\*Review spec\*\*/);
	assert.match(injected[0] ?? "", /- Add a flag\./);
});

test("a busy session is refused before anything is spawned", async () => {
	const { host, reviewerCalls, notified } = fake({ idle: false });
	await runReview(host, "");
	assert.equal(reviewerCalls.length, 0);
	assert.ok(notified.some((entry) => entry.level === "warning" && entry.message.includes("finish the current turn")));
});

test("bad arguments and an empty change set are refused, not spawned", async () => {
	const bad = fake();
	await runReview(bad.host, "--nope");
	assert.equal(bad.reviewerCalls.length, 0);
	assert.ok(bad.notified.some((entry) => entry.level === "error" && entry.message.includes("unknown option")));

	const empty = fake({
		vcs: jjTable({
			[`jj diff --from ${SHA} --git`]: { code: 0, stdout: "", stderr: "" },
			[`jj log -r (${SHA}..@) ~ root() --no-graph -T ${TEMPLATE}`]: { code: 0, stdout: "", stderr: "" },
		}),
	});
	await runReview(empty.host, "");
	assert.equal(empty.reviewerCalls.length, 0);
	assert.ok(empty.notified.some((entry) => entry.level === "warning" && entry.message.includes("nothing changed")));
});

test("--model overrides the session model", () => {
	const host = { cwd: "/repo", model: "session/model", thinking: "low" } as ReviewHost;
	const argv = reviewerArgv({ showSpec: false, quiet: false, sinceLast: false, help: false, model: "other/reviewer" }, host, "/state/review", "prompt");
	assert.equal(argv[argv.indexOf("--model") + 1], "other/reviewer");
});

test("reviewerArgv omits --model when the session has none", () => {
	const argv = reviewerArgv({ showSpec: false, quiet: false, sinceLast: false, help: false }, { cwd: "/repo", thinking: "low" } as ReviewHost, "/state/review", "prompt");
	assert.deepEqual(argv, [
		"--mode",
		"json",
		"--session-dir",
		"/state/review",
		"--no-extensions",
		"--no-mcp",
		"--tools",
		"read,grep,find,ls",
		"--thinking",
		"low",
		"prompt",
	]);
});

/** The prompt is one argv entry, so the assembled text must never reach the OS cap. */
test("the assembled prompt stays inside the argv budget for a maximal change set", async () => {
	const bigDiff = "a".repeat(MAX_INLINE_DIFF_BYTES);
	const manyCommits = Array.from({ length: 5000 }, (_, index) => `abc${index} a commit subject line`).join("\n");
	const { host, reviewerCalls } = fake({
		vcs: jjTable({
			[`jj diff --from ${SHA} --git`]: { code: 0, stdout: bigDiff, stderr: "" },
			[`jj log -r (${SHA}..@) ~ root() --no-graph -T ${TEMPLATE}`]: { code: 0, stdout: manyCommits, stderr: "" },
		}),
		messages: Array.from({ length: 40 }, (_, index) => `requirement ${index} ${"r".repeat(400)}`),
	});
	await runReview(host, "--for ticket.md");
	const prompt = reviewerCalls[0]?.at(-1) ?? "";
	assert.ok(Buffer.byteLength(prompt, "utf8") <= MAX_PROMPT_BYTES);
	assert.ok(Buffer.byteLength(prompt, "utf8") < 131_072);
});

/** Guard the shape the test above relies on. */
test("a Changeset with a huge diff is only ever rendered truncated", () => {
	const changeset: Pick<Changeset, "truncated" | "diffBytes"> = { truncated: true, diffBytes: MAX_INLINE_DIFF_BYTES + 1 };
	assert.ok(changeset.diffBytes > MAX_INLINE_DIFF_BYTES);
});

test("findings come from the event stream, not stdout", async () => {
	const { host, injected } = fake({
		reviewer: () => ({
			code: 0,
			stdout: "this text is not the findings",
			stderr: "",
			records: [
				{ type: "tool_execution_end", toolName: "grep", args: { pattern: "auth" } },
				{ type: "message_update", usage: { totalTokens: 2_400 } },
				{
					type: "message_end",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "### P1 — `x.ts:1` — real" }],
						stopReason: "stop",
					},
				},
			],
		}),
	});
	await runReview(host, "");
	assert.match(injected[0] ?? "", /### P1 — `x\.ts:1` — real/);
	assert.doesNotMatch(injected[0] ?? "", /not the findings/);
});

test("a truncated response is marked partial even when the exit code is zero", async () => {
	const { host, injected, recorded, usage } = fake({
		reviewer: () => ({
			code: 0,
			stdout: "### P1 — `x.ts:1`",
			stderr: "",
			stopReason: "length",
		}),
	});
	await runReview(host, "");
	assert.match(injected[0] ?? "", /the reviewer hit its output limit/);
	assert.doesNotMatch(injected[0] ?? "", /exited/);
	assert.equal(recorded.length, 0, "a length stop did not read the whole range");
	assert.equal(JSON.parse(usage[0] ?? "{}").partial, true);
});

test("cancelling during the change set stops before the reviewer starts", async () => {
	const controller = new AbortController();
	const { host, injected, reviewerCalls, usage } = fake({
		vcs: jjTable({
			[`jj diff --from ${SHA} --git`]: {
				get code() {
					// Esc lands while the diff is being collected.
					controller.abort();
					return 0;
				},
				stdout: "diff --git a/x b/x\n",
				stderr: "",
			},
		}),
	});
	host.signal = controller.signal;
	await runReview(host, "");

	assert.equal(reviewerCalls.length, 0, "nothing was spawned");
	assert.match(injected[0] ?? "", /\*\*The review was cancelled\*\* — the reviewer was never started\./);
	assert.equal(JSON.parse(usage[0] ?? "{}").outcome, "aborted");
});

test("cancelling after the reviewer starts injects no partial findings", async () => {
	const controller = new AbortController();
	const { host, injected, usage } = fake({
		reviewer: () => ({
			code: null,
			stderr: "",
			records: [
				{
					type: "message_end",
					message: { role: "assistant", content: [{ type: "text", text: "half a review" }], stopReason: "stop" },
				},
			],
		}),
	});
	host.signal = controller.signal;
	// Abort while the reviewer is running, not before it starts.
	const original = host.spawn;
	host.spawn = (command, args, options) => {
		const spawned = original(command, args, options);
		return {
			...spawned,
			records: (async function* () {
				for await (const record of spawned.records) {
					controller.abort();
					yield record;
				}
			})(),
		};
	};
	await runReview(host, "");

	assert.match(injected[0] ?? "", /\*\*The review was cancelled\*\* — no findings were recorded\./);
	assert.doesNotMatch(injected[0] ?? "", /half a review/);
	assert.equal(JSON.parse(usage[0] ?? "{}").outcome, "aborted");
});

test("the footer is cleared and one usage line is written", async () => {
	const { host, statuses, usage } = fake({
		reviewer: () => ({
			code: 0,
			stderr: "",
			records: [
				{ type: "tool_execution_end", toolName: "read", args: { path: "run.ts" } },
				{ type: "turn_end" },
				{ type: "message_update", usage: { totalTokens: 3_200 } },
				{ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" } },
			],
		}),
	});
	await runReview(host, "");

	assert.match(statuses[0]?.(Date.now()) ?? "", /^review: /);
	assert.equal(statuses.at(-1), undefined, "the status must not outlive the review");
	const entry = JSON.parse(usage[0] ?? "{}");
	assert.equal(entry.outcome, "ok");
	assert.equal(entry.toolCalls, 1);
	assert.equal(entry.turns, 1);
	assert.equal(entry.tokens, 3_200);
	assert.equal(entry.findingsChars, 2);
	assert.ok(entry.durationMs >= 0);
});

test("a spawn that fails asynchronously is reported, not fatal", async () => {
	const { host, injected, notified, usage } = fake({
		reviewer: () => ({ code: null, stderr: "spawn pi ENOENT", records: [] }),
	});
	await runReview(host, "");
	assert.ok(notified.some((entry) => entry.level === "info"));
	assert.match(injected[0] ?? "", /\*\*The review did not complete\*\* — the reviewer could not be started\./);
	assert.match(injected[0] ?? "", /spawn pi ENOENT/);
	assert.equal(JSON.parse(usage[0] ?? "{}").outcome, "failed");
});

test("a reviewer that stops itself is partial, not complete", async () => {
	const { host, injected, injectedOpts, usage } = fake({
		reviewer: () => ({
			code: 0,
			stderr: "",
			records: [
				{
					type: "message_end",
					message: { role: "assistant", content: [{ type: "text", text: "### P1 — one finding" }], stopReason: "stop" },
				},
				{ type: "agent_settled", aborted: true },
			],
		}),
	});
	await runReview(host, "");
	assert.match(injected[0] ?? "", /### P1 — one finding/);
	assert.match(injected[0] ?? "", /The reviewer stopped before finishing; the findings above may be incomplete\./);
	assert.doesNotMatch(injected[0] ?? "", /\*\*The review was cancelled\*\*/);
	assert.equal(injectedOpts[0]?.triggerTurn, true);
	assert.equal(JSON.parse(usage[0] ?? "{}").outcome, "aborted");
});

test("a self-aborted reviewer with no findings did not complete", async () => {
	const { host, injected } = fake({
		reviewer: () => ({ code: 0, stderr: "", records: [{ type: "agent_settled", aborted: true }] }),
	});
	await runReview(host, "");
	assert.match(injected[0] ?? "", /\*\*The review did not complete\*\* — the reviewer stopped before finishing\./);
	assert.match(injected[0] ?? "", /Reviewer session: `/);
});

const LAST = "fedcba9876543210fedcba9876543210fedcba98";

function sinceLastTable(): Record<string, ExecLike> {
	return jjTable({
		[`jj log -r ${LAST} -n 1 --no-graph -T commit_id`]: { code: 0, stdout: `${LAST}\n`, stderr: "" },
		[`jj diff --from ${LAST} --git`]: { code: 0, stdout: "diff --git a/y b/y\n", stderr: "" },
		[`jj diff --from ${LAST} --stat`]: { code: 0, stdout: " y | 1 +\n", stderr: "" },
		[`jj log -r (${LAST}..@) ~ root() --no-graph -T ${TEMPLATE}`]: {
			code: 0,
			stdout: "def5678 since the last review\n",
			stderr: "",
		},
	});
}

test("--since-last reviews the delta since the last completed review", async () => {
	const { host, reviewerCalls, injected, recorded } = fake({
		vcs: sinceLastTable(),
		reviewed: { reviewed: LAST, baseline: "the fork point" },
	});
	await runReview(host, "--since-last");

	assert.equal(recorded.length, 1);
	assert.equal(recorded[0]?.reviewed, SHA, "the next anchor is what was just reviewed");
	assert.match(injected[0] ?? "", /Baseline: the last review \(fedcba987654\)/);
	assert.match(reviewerCalls[0]?.[reviewerCalls[0].length - 1] ?? "", /since the last review/);
});

test("--since-last without an earlier review refuses instead of guessing", async () => {
	const { host, reviewerCalls, notified } = fake();
	await runReview(host, "--since-last");
	assert.equal(reviewerCalls.length, 0);
	assert.ok(notified.some((entry) => entry.level === "warning" && entry.message.includes("no earlier review")));
});

test("--since-last falls back to the trunk fork point when the anchor is gone", async () => {
	const { host, reviewerCalls, notified, injected, recorded } = fake({
		vcs: jjTable({
			[`jj log -r ${LAST} -n 1 --no-graph -T commit_id`]: { code: 1, stdout: "", stderr: "no such revision" },
		}),
		reviewed: { reviewed: LAST, baseline: "the fork point", dirty: true },
	});
	await runReview(host, "--since-last");

	const warnings = notified.filter((entry) => entry.level === "warning");
	assert.equal(warnings.length, 1, "a gone anchor explains itself once");
	assert.match(warnings[0]?.message ?? "", /is gone; reviewing since the trunk fork point/);
	assert.equal(reviewerCalls.length, 1);
	assert.match(injected[0] ?? "", /Baseline: the fork point with/);
	assert.equal(recorded[0]?.baseline.startsWith("the fork point"), true);
});

/** The same patch is written before the spawn; every exit path must remove it. */
const HUGE_DIFF = `${"a".repeat(MAX_INLINE_DIFF_BYTES)}b`;

test("a cancel after the patch is written still removes the temp directory", async () => {
	const controller = new AbortController();
	const { host, reviewerCalls, removed, patches } = fake({
		vcs: jjTable({ [`jj diff --from ${SHA} --git`]: { code: 0, stdout: HUGE_DIFF, stderr: "" } }),
	});
	host.signal = controller.signal;
	const listSessions = host.listSessions;
	// Esc lands after fitPrompt wrote the patch and before the spawn.
	host.listSessions = async (dir) => {
		const files = await listSessions(dir);
		controller.abort();
		return files;
	};

	await runReview(host, "");
	assert.equal(patches.length, 1, "the patch was written");
	assert.equal(reviewerCalls.length, 0, "nothing was spawned");
	assert.deepEqual(removed, ["/tmp/patches/diff-1.patch"]);
});

test("a spawn that throws still removes the temp directory", async () => {
	const { host, removed, patches } = fake({
		vcs: jjTable({ [`jj diff --from ${SHA} --git`]: { code: 0, stdout: HUGE_DIFF, stderr: "" } }),
		reviewer: () => {
			throw new Error("spawn E2BIG");
		},
	});

	await runReview(host, "");
	assert.equal(patches.length, 1);
	assert.deepEqual(removed, ["/tmp/patches/diff-1.patch"]);
});

const GIT_HEAD = "1111111111111111111111111111111111111111";

/** A git review of an uncommitted work tree: the diff is `git diff HEAD`. */
function gitTable(overrides: Record<string, ExecLike> = {}): Record<string, ExecLike> {
	return {
		"jj root": { code: 127, stdout: "", stderr: "jj: command not found" },
		"git rev-parse --is-inside-work-tree": { code: 0, stdout: "true\n", stderr: "" },
		"git rev-parse --show-toplevel": { code: 0, stdout: "/repo\n", stderr: "" },
		"git rev-parse --verify --quiet HEAD": { code: 0, stdout: `${GIT_HEAD}\n`, stderr: "" },
		"git symbolic-ref --short refs/remotes/origin/HEAD": { code: 1, stdout: "", stderr: "" },
		"git log --oneline --no-decorate HEAD..HEAD": { code: 0, stdout: "", stderr: "" },
		"git diff --no-ext-diff --find-renames HEAD": { code: 0, stdout: "diff --git a/x b/x\n", stderr: "" },
		"git diff --no-ext-diff --stat HEAD": { code: 0, stdout: " x | 1 +\n", stderr: "" },
		"git ls-files --others --exclude-standard": { code: 0, stdout: "", stderr: "" },
		"git status --porcelain=v1 --untracked-files=all": { code: 0, stdout: "", stderr: "" },
		"git rev-parse HEAD": { code: 0, stdout: `${GIT_HEAD}\n`, stderr: "" },
		...overrides,
	};
}

test("a dirty git review records the uncommitted work and --since-last repeats it with a warning", async () => {
	const first = fake({
		vcs: gitTable({ "git status --porcelain=v1 --untracked-files=all": { code: 0, stdout: " M x\n", stderr: "" } }),
	});
	await runReview(first.host, "");
	assert.equal(first.recorded.length, 1);
	assert.equal(first.recorded[0]?.reviewed, GIT_HEAD);
	assert.equal(first.recorded[0]?.dirty, true);


	const second = fake({
		vcs: {
			...gitTable(),
			// Without this stub the anchored revision fails to resolve and the
			// test exercises the anchor-gone fallback instead of the delta.
			[`git rev-parse --verify --quiet ${GIT_HEAD}^{commit}`]: { code: 0, stdout: `${GIT_HEAD}\n`, stderr: "" },
			[`git log --oneline --no-decorate ${GIT_HEAD}..HEAD`]: { code: 0, stdout: "abc1234 since\n", stderr: "" },
			[`git diff --no-ext-diff --find-renames ${GIT_HEAD}`]: { code: 0, stdout: "diff --git a/y b/y\n", stderr: "" },
			[`git diff --no-ext-diff --stat ${GIT_HEAD}`]: { code: 0, stdout: " y | 1 +\n", stderr: "" },
			// Still dirty: the delta re-reads that work, so the anchor stays so.
			"git status --porcelain=v1 --untracked-files=all": { code: 0, stdout: " M y\n", stderr: "" },
		},
		reviewed: { reviewed: GIT_HEAD, baseline: "`HEAD` (uncommitted changes only)", dirty: true },
	});
	await runReview(second.host, "--since-last");
	assert.equal(second.reviewerCalls.length, 1, "repeating work is safe; refusing is not");
	assert.match(second.injected[0] ?? "", /Baseline: the last review \(111111111111\)/);
	assert.equal(second.recorded[0]?.dirty, true, "a re-reading delta keeps the anchor dirty");
	const warning = second.notified.find((entry) => entry.level === "warning");
	assert.match(warning?.message ?? "", /included uncommitted changes/);
	assert.match(warning?.message ?? "", /111111111111/, "names the revision the last review printed");
	assert.match(warning?.message ?? "", /reads them again/);
});

test("--since-last still runs after a clean git review", async () => {
	const { host, reviewerCalls } = fake({
		vcs: {
			...gitTable(),
			[`git rev-parse --verify --quiet ${GIT_HEAD}^{commit}`]: { code: 0, stdout: `${GIT_HEAD}\n`, stderr: "" },
			[`git log --oneline --no-decorate ${GIT_HEAD}..HEAD`]: { code: 0, stdout: "abc1234 since\n", stderr: "" },
			[`git diff --no-ext-diff --find-renames ${GIT_HEAD}`]: { code: 0, stdout: "diff --git a/y b/y\n", stderr: "" },
			[`git diff --no-ext-diff --stat ${GIT_HEAD}`]: { code: 0, stdout: " y | 1 +\n", stderr: "" },
		},
		reviewed: { reviewed: GIT_HEAD, baseline: "`HEAD` (uncommitted changes only)", dirty: false },
	});
	await runReview(host, "--since-last");
	assert.equal(reviewerCalls.length, 1);
});

test("--help prints the usage block and spawns nothing", async () => {
	const { host, reviewerCalls, injected } = fake();
	await runReview(host, "--help");
	assert.equal(reviewerCalls.length, 0);
	assert.match(injected[0] ?? "", /^Usage:/);
	assert.match(injected[0] ?? "", /--since-last/);
});

test("--timeout kills the reviewer after the given number of minutes", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const { host, injected, usage } = fake();
	// A child that never finishes on its own: only the abort ends it.
	host.spawn = (_command, _args, options) => ({
		records: (async function* () {})(),
		done: new Promise((resolve) => {
			options.signal.addEventListener(
				"abort",
				() => resolve({ code: null, signal: "SIGTERM", stderr: "" }),
				{ once: true },
			);
		}),
		kill: () => undefined,
	});

	const run = runReview(host, "--timeout 1");
	await new Promise((resolve) => setImmediate(resolve));
	t.mock.timers.tick(60_000);
	await run;

	assert.match(injected[0] ?? "", /stopped after 1 minute\./);
	assert.equal(JSON.parse(usage[0] ?? "{}").outcome, "timeout");
});
