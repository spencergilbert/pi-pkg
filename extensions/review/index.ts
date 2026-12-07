/**
 * Review — /review
 *
 * Reviews the change set between a baseline and the working copy in a separate
 * process, with a context that holds the requester's words and the diff but not
 * this session's reasoning, and with no write tools declared at all:
 *
 *     pi --mode json --session-dir <session dir>/review/ --no-extensions
 *           --no-mcp --tools read,grep,find,ls [--model <reviewer>]
 *           [--thinking <level>] <prompt>
 *
 * The findings come back as one `review` message, and a clean review records the
 * revision it covered as one `review-state` session entry. What else persists is
 * deliberate: the reviewer's own session under `<session dir>/review/`, one
 * JSONL usage record per review, and that anchor. There is no tool for the model
 * to call. Usage:
 *
 *   /review                     review since the trunk fork point
 *   /review <ref>               review since a revision (a delta, if it is the
 *                               revision the last review printed)
 *   /review --for "<text>"      pin the spec to literal text
 *   /review --for <path>        pin the spec to a file
 *   /review --model <spec>      review with another model
 *   /review --thinking <level>  override the session's thinking level
 *   /review --since-last        review the delta since the last completed
 *                               review; a review that included uncommitted
 *                               changes warns, and its work is read again
 *   /review --show-spec         print the spec and provenance, spawn nothing
 *   /review --quiet             report the findings without starting a turn
 *   /review --help              print the flags (also what Tab completes)
 *
 * While it runs, a foreground modal shows the last tool, the tool count,
 * tokens, and elapsed time — from its own clock, so a reviewer stuck between
 * tool calls still visibly moves — and Esc or Ctrl+C cancels it: the agent is idle during
 * a review, so `ctx.signal` is undefined and only a component that owns input
 * can see the key. A cancelled review injects no findings — only the cancellation
 * notice — since a partial list
 * with a caveat is the "looks finished" failure this exists to avoid; a
 * 20-minute timeout stands in for nobody watching. Each review appends one
 * JSONL usage record to `<session dir>/review/usage.jsonl`.
 *
 * Findings start a turn that triages them — accept, dispute, or escalate — and
 * is told not to change code until asked. Each review keeps its own session
 * under `<session dir>/review/`, so the transcript can be re-read afterwards or
 * resumed with `pi --session <file>`; nothing prunes it, matching how Pi treats
 * every other session.
 *
 * The unit is always a range, never a single commit: a review of one commit in
 * the middle of a series reports work that later commits were going to do as
 * "unreachable", which is noise, not a finding.
 *
 * A review never writes into the repository. Above the inline cap the diff is
 * written to a fresh directory under the system temp dir and the prompt points
 * at it, where the reviewer's own `read` limits paginate it.
 *
 * This file only adapts Pi to `ReviewHost`; `run.ts` owns the behaviour and its
 * tests. The loop contract arrives through `./inputs.ts`, which imports
 * `reduceLoopEntries` from `extensions/loop/state.ts` — a deliberate one-way
 * dependency on the loop's entry format.
 */

import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { REVIEW_ENTRY_TYPE, runReview, type ReviewHost, type SpawnedReviewer } from "./run.ts";
import { parseRecord, splitRecords, type ReviewRecord } from "./stream.ts";
import { createReviewModal, type ModalResult, type ReviewModal } from "./modal.ts";
import { reviewArgumentCompletions } from "./inputs.ts";
import { ensureSessionDir, listSessions } from "./sessions.ts";

const MESSAGE_TYPE = "review";
const KILL_GRACE_MS = 5_000;
const MAX_STDERR_BYTES = 8_192;

/**
 * Spawn the reviewer and turn its JSONL stdout into records as they arrive.
 *
 * The stream must be drained continuously — a reader that stops consuming
 * stalls the child once the pipe buffer fills — so records queue up here and
 * the consumer takes them at its own pace; a review's stream is small.
 */
export function spawnReviewer(
	command: string,
	args: string[],
	options: { cwd: string; signal: AbortSignal },
): SpawnedReviewer {
	const child = spawn(command, args, { cwd: options.cwd, stdio: ["ignore", "pipe", "pipe"] });
	const decoder = new StringDecoder("utf8");
	const queue: ReviewRecord[] = [];
	let buffer = "";
	let closed = false;
	let wake: (() => void) | undefined;
	let stderr = "";

	const push = (line: string): void => {
		const record = parseRecord(line);
		if (!record) return;
		queue.push(record);
		wake?.();
	};
	const drain = (final: boolean): void => {
		const { records, rest } = splitRecords(buffer);
		buffer = rest;
		for (const line of records) push(line);
		if (final && buffer.trim()) push(buffer);
	};

	child.stdout.on("data", (chunk: Buffer) => {
		buffer += decoder.write(chunk);
		drain(false);
	});
	child.stderr.on("data", (chunk: Buffer) => {
		stderr += chunk.toString("utf8");
		if (stderr.length > MAX_STDERR_BYTES) stderr = stderr.slice(-MAX_STDERR_BYTES);
	});

	const kill = (): void => {
		if (closed || child.killed) return;
		child.kill("SIGTERM");
		// A child that ignores SIGTERM must not outlive the run.
		setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS).unref();
	};
	options.signal.addEventListener("abort", kill, { once: true });
	// An already-aborted signal never fires the listener: kill at once instead.
	if (options.signal.aborted) kill();

	let settled = false;
	let settle: ((exit: { code: number | null; signal: string | null; stderr: string }) => void) | undefined;
	const done = new Promise<{ code: number | null; signal: string | null; stderr: string }>((resolve) => {
		settle = resolve;
	});
	const finish = (exit: { code: number | null; signal: string | null; stderr: string }): void => {
		if (settled) return;
		settled = true;
		settle?.(exit);
	};
	// A spawn failure (ENOENT, EACCES) arrives here, not as a throw: without
	// this listener it would be an unhandled 'error' and take Pi down.
	child.on("error", (error: Error) => {
		buffer += decoder.end();
		drain(true);
		closed = true;
		wake?.();
		finish({ code: null, signal: null, stderr: `${stderr}${error.message}`.trim() });
	});
	child.on("close", (code, signal) => {
		buffer += decoder.end();
		drain(true);
		closed = true;
		wake?.();
		finish({ code, signal, stderr });
	});

	const records: AsyncIterable<ReviewRecord> = {
		async *[Symbol.asyncIterator]() {
			for (;;) {
				const next = queue.shift();
				if (next !== undefined) {
					yield next;
					continue;
				}
				if (closed) return;
				await new Promise<void>((resolve) => {
					wake = resolve;
				});
				wake = undefined;
			}
		},
	};

	return { records, done, kill };
}

let running = false;

function modelId(ctx: ExtensionContext): string | undefined {
	const model = ctx.model;
	return model ? `${model.provider}/${model.id}` : undefined;
}

/** What the interactive surface supplies: the cancel signal and the paint sink. */
interface ReviewView {
	signal: AbortSignal;
	status(paint: ((now: number) => string) | undefined): void;
}

function host(pi: ExtensionAPI, ctx: ExtensionContext, view: ReviewView): ReviewHost {
	return {
		cwd: ctx.cwd,
		model: modelId(ctx),
		thinking: pi.getThinkingLevel(),
		isIdle: () => ctx.isIdle(),
		branch: () => {
			const leaf = ctx.sessionManager.getLeafId();
			return leaf ? ctx.sessionManager.getBranch(leaf) : [];
		},
		run: (command, args, options) => pi.exec(command, args, options),
		signal: view.signal,
		spawn: (command, args, options) => spawnReviewer(command, args, options),
		status: view.status,
		recordReview: (reviewed, baseline, dirty) => {
			pi.appendEntry(REVIEW_ENTRY_TYPE, { action: "reviewed", reviewed, baseline, dirty, at: Date.now() });
		},
		appendUsage: async (directory, line) => {
			await mkdir(directory, { recursive: true });
			await appendFile(join(directory, "usage.jsonl"), line, "utf8");
		},
		notify: (message, level) => ctx.ui.notify(message, level),
		inject: (content, options) =>
			pi.sendMessage(
				{ customType: MESSAGE_TYPE, content, display: true },
				{ triggerTurn: options?.triggerTurn ?? false },
			),
		sessionDir: ensureSessionDir,
		listSessions,
		writePatch: async (diff) => {
			const dir = await mkdtemp(join(tmpdir(), "pi-review-"));
			const path = join(dir, "diff.patch");
			await writeFile(path, diff, "utf8");
			return path;
		},
		removePatch: async (path) => {
			// The whole mkdtemp directory goes; the file alone would leave the dir behind.
			await rm(dirname(path), { recursive: true, force: true }).catch(() => undefined);
		},
		readTextFile: async (path) => {
			try {
				return await readFile(path, "utf8");
			} catch {
				return null;
			}
		},
	};
}

export default function reviewExtension(pi: ExtensionAPI) {
	pi.registerCommand("review", {
		description: "Review the change set since a baseline in a separate, read-only process.",
		getArgumentCompletions: reviewArgumentCompletions,
		handler: async (argsText, ctx) => {
			if (running) {
				ctx.ui.notify("review: a review is already running", "warning");
				return;
			}
			running = true;
			const controller = new AbortController();
			let modal: ReviewModal | undefined;
			let closed: Promise<ModalResult> | undefined;
			try {
				if (ctx.mode === "tui") {
					// Esc only reaches us while a component owns input: the agent is
					// idle during a review, so `ctx.signal` is undefined.
					closed = ctx.ui.custom<ModalResult>((tui, theme, keybindings, done) => {
						const created = createReviewModal(tui, theme, keybindings, done);
						modal = created;
						return created.component;
					});
					void closed.then((result) => {
						if (result === "cancelled") controller.abort();
					});
				}
				try {
					await runReview(host(pi, ctx, { signal: controller.signal, status: (paint) => modal?.paint(paint) }), argsText);
				} finally {
					modal?.close("finished");
					await closed?.catch(() => undefined);
				}
			} finally {
				running = false;
			}
		},
	});
}
