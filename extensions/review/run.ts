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
 * - **Stdout wins over the exit code.** Print mode writes the assistant text
 *   before setting exit 1 when the model hits its output limit, so findings can
 *   arrive with a non-zero exit. Discarding them would mislabel a complete
 *   review as a failed one.
 * - **No review state.** Nothing is written except the findings message and,
 *   for a large change set, a patch file in the temp directory.
 */

import {
	baselineLabel,
	collectChangeset,
	detectVcs,
	isEmpty,
	repoRoot,
	resolveBaseline,
	type Changeset,
	type Run,
} from "./changeset.ts";
import { parseReviewArgs, resolveForSpec, specSources, type EntryLike, type ReviewArgs } from "./inputs.ts";
import { buildReviewPrompt, MAX_PROMPT_BYTES, provenanceLine } from "./prompt.ts";
import { assembleSpec, renderSpec, type Spec } from "./spec.ts";

const REVIEWER_TOOLS = "read,grep,find,ls";
const VCS_TIMEOUT_MS = 30_000;
const REVIEW_TIMEOUT_MS = 20 * 60_000;
const MAX_STDERR_LINES = 20;

export interface ExecLike {
	code: number;
	stdout: string;
	stderr: string;
	killed?: boolean;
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
	notify(message: string, level: "info" | "warning" | "error"): void;
	/** One `review` message in the transcript. */
	inject(content: string, options?: { triggerTurn?: boolean }): void;
	/** Directory for reviewer sessions. Created, and pruned, by the host. */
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
	const argv = ["-p", "--session-dir", sessionDir, "--no-extensions", "--no-mcp", "--tools", REVIEWER_TOOLS];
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

function stoppedNote(result: ExecLike): string {
	const detail = tail(result.stderr);
	const reason = result.killed ? "was killed" : `exited ${result.code}`;
	const caveat = detail ? `\n\n\`\`\`text\n${detail}\n\`\`\`` : "";
	return `\n\n---\nThe reviewer ${reason}; the findings above may be incomplete.${caveat}`;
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
	if (!host.isIdle()) {
		host.notify("review: finish the current turn first", "warning");
		return;
	}

	const run = vcsRun(host);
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
	const resolved = await resolveBaseline(run, root, vcs, args.ref);
	if ("error" in resolved) {
		host.notify(`review: ${resolved.error}`, "error");
		return;
	}
	const collected = await collectChangeset(run, root, resolved.baseline);
	if ("error" in collected) {
		host.notify(`review: ${collected.error}`, "error");
		return;
	}
	const changeset = collected.changeset;
	if (isEmpty(changeset)) {
		host.notify(`review: nothing changed since ${baselineLabel(resolved.baseline)}`, "warning");
		return;
	}

	const sources = specSources(host.branch());
	const explicit = args.forSpec === undefined ? undefined : await resolveForSpec(args.forSpec, host.readTextFile);
	const spec = assembleSpec({ explicit, loop: sources.loop, messages: sources.messages });

	if (args.showSpec) {
		host.inject(`**Review spec** — ${provenanceLine({ spec, changeset })}\n\n${renderSpec(spec)}`);
		return;
	}

	const { prompt, patchPath } = await fitPrompt(host, args, spec, changeset);
	const sessions = await host.sessionDir();
	const before = await host.listSessions(sessions);

	host.notify(`review: reading ${baselineLabel(resolved.baseline)}`, "info");
	let result: ExecLike;
	try {
		try {
			result = await host.run("pi", reviewerArgv(args, host, sessions, prompt), {
				cwd: root,
				timeout: REVIEW_TIMEOUT_MS,
			});
		} finally {
			if (patchPath) await host.removePatch(patchPath);
		}
	} catch (error) {
		const detail = message(error);
		host.notify(`review: could not start the reviewer: ${detail}`, "error");
		host.inject(findingsMessage(spec, changeset, `**The review did not run** — ${detail}`));
		return;
	}

	const session = (await host.listSessions(sessions)).find((file) => !before.includes(file));
	const where = session ? `\n\nReviewer session: \`${session}\`` : "";
	const findings = result.stdout.trim();
	if (findings) {
		const note = result.code === 0 && !result.killed ? "" : stoppedNote(result);
		const trigger = !args.quiet;
		host.inject(findingsMessage(spec, changeset, `${findings}${note}${where}${trigger ? TRIAGE : ""}`), {
			triggerTurn: trigger,
		});
		return;
	}

	const reason = result.killed
		? `timed out after ${Math.round(REVIEW_TIMEOUT_MS / 60_000)} minutes`
		: `exited ${result.code} without writing findings`;
	const detail = tail(result.stderr);
	host.inject(
		findingsMessage(
			spec,
			changeset,
			`**The review did not complete** — the reviewer ${reason}.${detail ? `\n\n\`\`\`text\n${detail}\n\`\`\`` : ""}`,
		),
	);
}
