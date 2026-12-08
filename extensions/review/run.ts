/**
 * Review — orchestration
 *
 * The command handler's body, minus the harness: `runReview` takes a `ReviewHost`
 * so the invocation shape, the budgets, and every failure branch can be tested
 * without spawning a model. `index.ts` adapts Pi to this interface and does
 * nothing else.
 *
 * Three boundaries this module owns:
 *
 * - **The prompt must fit one argv entry.** Linux caps a single argument at
 *   `MAX_ARG_STRLEN` (131,072 bytes) and a spawn above it fails with `E2BIG`
 *   before the reviewer starts. The section caps keep normal reviews inside
 *   `MAX_PROMPT_BYTES`; if the assembled prompt still exceeds it, the diff is
 *   moved to a patch file and the prompt rebuilt, so the failure is impossible
 *   rather than unlikely.
 * - **The event stream is the record.** The reviewer runs in `--mode json`, so
 *   the findings are the last assistant `message_end`, not stdout, and
 *   `stopReason` — not only the exit code — decides whether they are partial.
 *   An errored message clears earlier narration: text emitted before a provider
 *   fails is not findings. The stream also carries progress, so a long review is
 *   visibly alive and Esc can cancel it; the timeout stays as the backstop for
 *   nobody watching.
 * - **The probes are instrumented too.** Resolving a baseline and collecting a
 *   large diff can take seconds, so the display shows a phase line and every
 *   probe is followed by a cancel check: an Esc there declines to spawn rather
 *   than leaving a reviewer running with nobody watching for it.
 * - **No review state.** Nothing is written except the findings message, one
 *   `review-state` entry naming the revision a clean review covered, and a
 *   patch file in the temp directory while a large change set is reviewed.
 */

import {
	baselineLabel,
	collectChangeset,
	detectVcs,
	isEmpty,
	repoRoot,
	resolveBaseline,
	shortRevision,
	type BaselineResolution,
	type Changeset,
	type Run,
} from "./changeset.ts";
import {
	parseReviewArgs,
	resolveForSpec,
	REVIEW_USAGE,
	specSources,
	type EntryLike,
	type ReviewArgs,
} from "./inputs.ts";
import { buildReviewPrompt, MAX_PROMPT_BYTES, provenanceLine } from "./prompt.ts";
import { assembleSpec, renderSpec, type Spec } from "./spec.ts";
import {
	initialProgress,
	progressFrom,
	statusLine,
	usageLine,
	type ReviewProgress,
	type ReviewRecord,
	type ReviewUsageEntry,
} from "./stream.ts";

const REVIEWER_TOOLS = "read,grep,find,ls";
const VCS_TIMEOUT_MS = 30_000;
/** Default wall-clock limit; `--timeout` overrides it per review. */
const DEFAULT_TIMEOUT_MINUTES = 20;
const MAX_STDERR_LINES = 20;
/** Session entry recording the revision a completed review covered. */
export const REVIEW_ENTRY_TYPE = "review-state";

export interface ReviewedAnchor {
	reviewed: string;
	baseline: string;
	/** The review covered uncommitted changes, which `reviewed` does not name. */
	dirty: boolean;
}

/** Newest completed review on the branch, newest first. */
export function lastReviewed(entries: readonly EntryLike[]): ReviewedAnchor | undefined {
	for (let index = entries.length - 1; index >= 0; index -= 1) {
		const entry = entries[index];
		if (entry?.type !== "custom" || entry.customType !== REVIEW_ENTRY_TYPE) continue;
		const data = entry.data;
		if (data === null || typeof data !== "object") continue;
		const record = data as Record<string, unknown>;
		if (record.action !== "reviewed" || typeof record.reviewed !== "string") continue;
		return {
			reviewed: record.reviewed,
			baseline: typeof record.baseline === "string" ? record.baseline : "unknown",
			dirty: record.dirty === true,
		};
	}
	return undefined;
}

export interface ExecLike {
	code: number;
	stdout: string;
	stderr: string;
	killed?: boolean;
}

/** What a finished reviewer left behind; `null` means "no exit code". */
export interface ExitStatus {
	code: number | null;
	signal: string | null;
	/** The tail of stderr, for a failure message. */
	stderr: string;
}

export interface SpawnedReviewer {
	/** Parsed records, in order, as they arrive. */
	records: AsyncIterable<ReviewRecord>;
	done: Promise<ExitStatus>;
	kill(): void;
}

export interface ReviewHost {
	cwd: string;
	/** `provider/id` of the reviewer, or undefined to let the subprocess decide. */
	model?: string;
	thinking: string;
	isIdle(): boolean;
	branch(): readonly EntryLike[];
	/** Resolves with the exit code; may reject when the process cannot start. */
	run(command: string, args: string[], options: { cwd: string; timeout: number }): Promise<ExecLike>;
	/** Cancellation: the modal's Esc, or the timeout. */
	signal?: AbortSignal;
	/** Spawn the reviewer; the records arrive while it runs. */
	spawn(command: string, args: string[], options: { cwd: string; signal: AbortSignal }): SpawnedReviewer;
	/**
	 * The progress surface. A painter rather than a string so the display owns
	 * its clock: elapsed time has to move while the stream is silent.
	 */
	status(paint: ((now: number) => string) | undefined): void;
	/** Append one JSONL record to `<directory>/usage.jsonl`. */
	appendUsage(directory: string, line: string): Promise<void>;
	/** Record the revision a completed review covered, for `--since-last`. */
	recordReview(reviewed: string, baseline: string, dirty: boolean): void;
	notify(message: string, level: "info" | "warning" | "error"): void;
	/** One `review` message in the transcript. */
	inject(content: string, options?: { triggerTurn?: boolean }): void;
	/** Directory for reviewer sessions. Created by the host; never pruned. */
	sessionDir(): Promise<string>;
	/** Session files in `dir`, newest first. */
	listSessions(dir: string): Promise<string[]>;
	writePatch(diff: string): Promise<string>;
	/** Best effort: the reviewer has already read it by the time this runs. */
	removePatch(path: string): Promise<void>;
	readTextFile(path: string): Promise<string | null>;
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function tail(text: string): string {
	const lines = text.trim().split("\n").filter(Boolean);
	return lines.slice(-MAX_STDERR_LINES).join("\n");
}

function size(text: string): number {
	return Buffer.byteLength(text, "utf8");
}

function vcsRun(host: ReviewHost): Run {
	return async (command, args, cwd) => {
		try {
			const result = await host.run(command, args, { cwd, timeout: VCS_TIMEOUT_MS });
			// pi.exec resolves a killed process with code 0; a killed probe failed.
			return { code: result.killed ? 1 : result.code, stdout: result.stdout, stderr: result.stderr };
		} catch (error) {
			return { code: 1, stdout: "", stderr: message(error) };
		}
	};
}

/** The exact spawn, exported so a test can assert the flags rather than the prose. */
export function reviewerArgv(args: ReviewArgs, host: ReviewHost, sessionDir: string, prompt: string): string[] {
	// The reviewer's session is kept, so a review can be re-read afterwards and
	// resumed for a follow-up; `--session-dir` keeps it out of the human's list.
	const argv = ["--mode", "json", "--session-dir", sessionDir, "--no-extensions", "--no-mcp", "--tools", REVIEWER_TOOLS];
	const model = args.model ?? host.model;
	if (model) argv.push("--model", model);
	argv.push("--thinking", args.thinking ?? host.thinking);
	argv.push(prompt);
	return argv;
}

/** Appended when the findings start a turn, so the agent triages before acting. */
const TRIAGE =
	"\n\n---\nTriage these findings: say which you accept, which you dispute, and which need a decision. If the review found nothing, say so in one line. Do not change code until I say so.";

function findingsMessage(spec: Spec, changeset: Changeset, body: string): string {
	return `**Review** — ${provenanceLine({ spec, changeset })}\n\n${body}`;
}

/**
 * Second opinion on a run that produced findings anyway: a truncated response
 * sets `stopReason` to `length`, and a crash after the last message can still
 * leave a non-zero exit. Both mean the list may be short, not that it is wrong.
 */
function earlyNote(exit: ExitStatus, progress: ReviewProgress): string {
	const reasons: string[] = [];
	if (progress.stopReason === "length") reasons.push("the reviewer hit its output limit");
	if (exit.code !== null && exit.code !== 0) reasons.push(`the reviewer exited ${exit.code}`);
	if (reasons.length === 0) return "";
	const detail = tail(exit.stderr);
	const caveat = detail ? `\n\n\`\`\`text\n${detail}\n\`\`\`` : "";
	return `\n\n---\nThe review ended early — ${reasons.join("; ")}. The findings above may be incomplete.${caveat}`;
}

/**
 * Whether the reviewer read the whole range. Only a clean review may move the
 * `--since-last` anchor: a length stop or an early exit left work unread, and
 * recording the tip anyway would skip exactly that work next time.
 */
function cleanReview(exit: ExitStatus, progress: ReviewProgress, aborted: boolean): boolean {
	if (aborted || progress.aborted) return false;
	if (exit.code !== 0) return false;
	if (progress.stopReason === "length") return false;
	if (progress.error) return false;
	return true;
}

/**
 * Build a prompt the OS will accept. Returns the text and the patch path, which
 * is created when the diff was already too large or when the first attempt
 * overflowed the argv budget.
 */
async function fitPrompt(
	host: ReviewHost,
	args: ReviewArgs,
	spec: Spec,
	changeset: Changeset,
): Promise<{ prompt: string; patchPath?: string }> {
	let patchPath = changeset.truncated ? await host.writePatch(changeset.diff) : undefined;
	let prompt = buildReviewPrompt({ spec, changeset, patchPath });
	if (size(prompt) <= MAX_PROMPT_BYTES) return { prompt, patchPath };

	// Last resort: the sections are each capped, so this is belt and braces, but
	// it turns "the spawn failed with E2BIG" into "the diff moved to a file".
	patchPath ??= await host.writePatch(changeset.diff);
	prompt = buildReviewPrompt({ spec, changeset: { ...changeset, truncated: true }, patchPath });
	return { prompt, patchPath };
}

export async function runReview(host: ReviewHost, argsText: string): Promise<void> {
	const args = parseReviewArgs(argsText);
	if (args.error) {
		host.notify(`review: ${args.error}`, "error");
		return;
	}
	if (args.help) {
		host.inject(REVIEW_USAGE);
		return;
	}
	if (!host.isIdle()) {
		host.notify("review: finish the current turn first", "warning");
		return;
	}

	const run = vcsRun(host);
	// Instrumented before the first probe: resolving a baseline on a large range
	// is real work, and a spinner with no escape was the silence that started
	// this. The timeout covers the probes too, not only the child.
	const started = Date.now();
	const controller = new AbortController();
	let timedOut = false;
	const timeoutMinutes = args.timeoutMinutes ?? DEFAULT_TIMEOUT_MINUTES;
	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, timeoutMinutes * 60_000);
	const forwardAbort = () => controller.abort();
	host.signal?.addEventListener("abort", forwardAbort, { once: true });
	// A signal that is already aborted never fires its listener.
	if (host.signal?.aborted) controller.abort();

	/** Before the reviewer exists there is no progress, only a phase. */
	let phase: string | undefined = "resolving the baseline";
	let progress = initialProgress();
	let exit: ExitStatus = { code: null, signal: null, stderr: "" };
	let session: string | undefined;
	let outcome: ReviewUsageEntry["outcome"] = "failed";
	/** The findings were marked incomplete, so the anchor must not move. */
	let partial = false;
	let attempted = false;
	let sessions: string | undefined;
	let baseline = "unknown";
	let anchor: ReviewedAnchor | undefined;
	/** Owned from `fitPrompt` until the final cleanup, so no exit path leaks it. */
	let patchPath: string | undefined;

	host.status((now) => (phase ? `review: ${phase}…` : statusLine(progress, now - started)));

	// Every probe is a place Esc can land, so each one is followed by a check.
	const cancelled = (): boolean => {
		if (!controller.signal.aborted) return false;
		outcome = "aborted";
		host.inject("**The review was cancelled** — the reviewer was never started.");
		return true;
	};

	try {
		const vcs = await detectVcs(run, host.cwd);
		if (!vcs) {
			host.notify("review: not a jj or git repository", "error");
			return;
		}
		const root = await repoRoot(run, host.cwd, vcs);
		if (!root) {
			host.notify("review: could not resolve the repository root", "error");
			return;
		}
		if (cancelled()) return;

		phase = "collecting the change set";
		let resolved: BaselineResolution;
		if (args.sinceLast) {
			const last = lastReviewed(host.branch());
			if (!last) {
				host.notify("review: no earlier review in this session; run /review once first", "warning");
				return;
			}
			const anchored = await resolveBaseline(run, root, vcs, last.reviewed);
			if ("error" in anchored) {
				// Dangling after a rewrite or gc: a wider review beats no review.
				// No dirty warning here: the anchor was not used, so there is no
				// repeated work to explain and two warnings would contradict.
				host.notify(
					`review: the last reviewed revision (${last.reviewed}) is gone; reviewing since the trunk fork point instead`,
					"warning",
				);
				resolved = await resolveBaseline(run, root, vcs, undefined);
			} else {
				if (last.dirty) {
					// The anchor names a commit, but that review included the working
					// tree, so the delta re-reads that work. Repeating effort is the
					// safe direction — skipping is not — and refusing here would be
					// permanent, since committing does not rewrite the record.
					host.notify(
						`review: the last review (${shortRevision(last.reviewed)}) included uncommitted changes; this delta reads them again alongside anything committed since`,
						"warning",
					);
				}
				resolved = { baseline: { ...anchored.baseline, origin: "review" } };
			}
		} else {
			resolved = await resolveBaseline(run, root, vcs, args.ref);
		}
		if ("error" in resolved) {
			host.notify(`review: ${resolved.error}`, "error");
			return;
		}
		baseline = baselineLabel(resolved.baseline);
		const collected = await collectChangeset(run, root, resolved.baseline);
		if ("error" in collected) {
			host.notify(`review: ${collected.error}`, "error");
			return;
		}
		if (cancelled()) return;

		const changeset = collected.changeset;
		if (isEmpty(changeset)) {
			host.notify(`review: nothing changed since ${baseline}`, "warning");
			return;
		}

		const sources = specSources(host.branch());
		const explicit =
			args.forSpec === undefined ? undefined : await resolveForSpec(args.forSpec, host.readTextFile);
		const spec = assembleSpec({ explicit, loop: sources.loop, messages: sources.messages });

		if (args.showSpec) {
			host.inject(`**Review spec** — ${provenanceLine({ spec, changeset })}\n\n${renderSpec(spec)}`);
			return;
		}

		phase = "starting the reviewer";
		const fitted = await fitPrompt(host, args, spec, changeset);
		const prompt = fitted.prompt;
		patchPath = fitted.patchPath;
		sessions = await host.sessionDir();
		const before = await host.listSessions(sessions);
		if (cancelled()) return;

		host.notify(`review: reading ${baseline}`, "info");
		phase = undefined;
		attempted = true;

		let spawned: SpawnedReviewer;
		try {
			spawned = host.spawn("pi", reviewerArgv(args, host, sessions, prompt), {
				cwd: root,
				signal: controller.signal,
			});
		} catch (error) {
			const detail = message(error);
			host.notify(`review: could not start the reviewer: ${detail}`, "error");
			host.inject(findingsMessage(spec, changeset, `**The review did not run** — ${detail}`));
			return;
		}

		// Fold eagerly: the painter reads `progress` whenever the display ticks.
		// The outer cleanup owns the patch, so a cancel or a throw here cannot
		// leave it behind.
		for await (const record of spawned.records) {
			progress = progressFrom(progress, record);
		}
		exit = await spawned.done;

		session = (await host.listSessions(sessions)).find((file) => !before.includes(file));
		const where = session ? `\n\nReviewer session: \`${session}\`` : "";
		const findings = progress.findings?.trim();

		if (host.signal?.aborted) {
			// Cancelled by the requester: a partial list with a caveat is exactly
			// the "looks finished" failure this extension exists to prevent.
			outcome = "aborted";
			host.inject(
				findingsMessage(spec, changeset, `**The review was cancelled** — no findings were recorded.${where}`),
			);
			return;
		}
		if (timedOut) {
			outcome = "timeout";
			host.inject(
				findingsMessage(
					spec,
					changeset,
					`**The review did not complete** — the reviewer was stopped after ${timeoutMinutes} ${timeoutMinutes === 1 ? "minute" : "minutes"}.${where}`,
				),
			);
			return;
		}
		if (progress.aborted) {
			// The child stopped itself — a SIGINT to the process group, or a
			// provider abort — which our own controller never sees. Whatever it
			// wrote first is still short, so it is partial, not complete.
			outcome = "aborted";
			const trigger = findings !== undefined && !args.quiet;
			const body = findings
				? `${findings}\n\n---\nThe reviewer stopped before finishing; the findings above may be incomplete.${where}${trigger ? TRIAGE : ""}`
				: `**The review did not complete** — the reviewer stopped before finishing.${where}`;
			host.inject(findingsMessage(spec, changeset, body), { triggerTurn: trigger });
			return;
		}
		if (progress.stopReason === "error" || progress.error) {
			// A provider failure after the reviewer started talking: the narration
			// is not findings, so it never counts as a completed review.
			outcome = "failed";
			const reason = progress.error ? `: ${progress.error}` : "";
			const trigger = findings !== undefined && !args.quiet;
			const body = findings
				? `${findings}\n\n---\nThe reviewer errored before finishing${reason}; the findings above may be incomplete.${where}${trigger ? TRIAGE : ""}`
				: `**The review did not complete** — the reviewer errored${reason}.${where}`;
			host.inject(findingsMessage(spec, changeset, body), { triggerTurn: trigger });
			return;
		}
		if (findings) {
			const trigger = !args.quiet;
			outcome = "ok";
			const note = earlyNote(exit, progress);
			partial = note !== "";
			// The next `--since-last` starts where this review ended. A partial
			// review must not move the anchor past work it never read; an empty
			// delta never records either, or the anchor would move unread.
			if (changeset.head && cleanReview(exit, progress, controller.signal.aborted || timedOut)) {
				anchor = { reviewed: changeset.head, baseline, dirty: changeset.dirty };
			}
			host.inject(
				findingsMessage(spec, changeset, `${findings}${note}${where}${trigger ? TRIAGE : ""}`),
				{ triggerTurn: trigger },
			);
			return;
		}

		outcome = "failed";
		const reason = exit.signal
			? `was killed by ${exit.signal}`
			: exit.code === null
				? "could not be started"
				: `exited ${exit.code}`;
		const detail = tail(exit.stderr);
		host.inject(
			findingsMessage(
				spec,
				changeset,
				`**The review did not complete** — the reviewer ${reason}${exit.code === null && !exit.signal ? "" : " without writing findings"}.${detail ? `\n\n\`\`\`text\n${detail}\n\`\`\`` : ""}${where}`,
			),
		);
	} finally {
		clearTimeout(timer);
		host.signal?.removeEventListener("abort", forwardAbort);
		host.status(undefined);
		// Covers every path after `fitPrompt`: a cancel before the spawn and a
		// throwing spawn leak the mkdtemp directory otherwise. Clearing the path
		// first keeps the removal idempotent if cleanup ever runs twice.
		if (patchPath) {
			const stale = patchPath;
			patchPath = undefined;
			await host.removePatch(stale).catch(() => undefined);
		}
		if (anchor) host.recordReview(anchor.reviewed, anchor.baseline, anchor.dirty);
		// One line per review, cancels included: this is the thinking-level ledger.
		// Validation failures (no repository, nothing changed) are not reviews.
		try {
			const directory = sessions ?? (controller.signal.aborted ? await host.sessionDir() : undefined);
			if (directory && (attempted || controller.signal.aborted)) {
				await host.appendUsage(
					directory,
					usageLine({
						at: started,
						baseline,
						model: args.model ?? host.model,
						thinking: args.thinking ?? host.thinking,
						durationMs: Date.now() - started,
						toolCalls: progress.toolCalls,
						turns: progress.turns,
						tokens: progress.tokens,
						outcome,
						partial: partial || undefined,
						exitCode: exit.code ?? undefined,
						findingsChars: progress.findings?.length ?? 0,
						session,
					}),
				);
			}
		} catch (error) {
			host.notify(`review: could not write the usage log: ${message(error)}`, "warning");
		}
	}
}
