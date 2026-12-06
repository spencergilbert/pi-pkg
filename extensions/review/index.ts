/**
 * Review — /review
 *
 * Reviews the change set between a baseline and the working copy in a separate
 * process, with a context that holds the requester's words and the diff but not
 * this session's reasoning, and with no write tools declared at all:
 *
 *     pi -p --no-session --no-extensions --no-mcp --tools read,grep,find,ls
 *           [--model <reviewer>] [--thinking <level>] <prompt>
 *
 * The findings come back as one `review` message; nothing else persists, and
 * there is no tool for the model to call. Usage:
 *
 *   /review                     review since the trunk fork point
 *   /review <ref>               review since a revision (a delta, if it is the
 *                               revision the last review printed)
 *   /review --for "<text>"      pin the spec to literal text
 *   /review --for <path>        pin the spec to a file
 *   /review --model <spec>      review with another model
 *   /review --thinking <level>  override the session's thinking level
 *   /review --show-spec         print the spec and provenance, spawn nothing
 *   /review --quiet             report the findings without starting a turn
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

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { runReview, type ReviewHost } from "./run.ts";
import { ensureSessionDir, listSessions } from "./sessions.ts";

const MESSAGE_TYPE = "review";

let running = false;

function modelId(ctx: ExtensionContext): string | undefined {
	const model = ctx.model;
	return model ? `${model.provider}/${model.id}` : undefined;
}

function host(pi: ExtensionAPI, ctx: ExtensionContext): ReviewHost {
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
		handler: async (argsText, ctx) => {
			if (running) {
				ctx.ui.notify("review: a review is already running", "warning");
				return;
			}
			running = true;
			try {
				await runReview(host(pi, ctx), argsText);
			} finally {
				running = false;
			}
		},
	});
}
