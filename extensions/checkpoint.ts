/**
 * Checkpoint extension
 *
 * Snapshots the working copy at the start of each prompt's first turn so the
 * /tree navigation can restore code state to that point. jj snapshots the
 * working copy automatically before every command, so a checkpoint is one
 * `jj log` call: the immutable `commit_id` of `@` is the file-state anchor,
 * and `jj restore --from <commit_id>` replays it. Checkpoints record as
 * `checkpoint` custom session entries, keyed to the user entry that started
 * the turn, so they survive session reload.
 *
 * Only file contents are restored — no jj operation history is rewritten, no
 * bookmarks, commits, or workspaces are created — and restore never rewrites
 * the session's conversation state.
 *
 * The `checkpoint-restore` custom entries record each successful restore for
 * after-the-fact inspection (the session log is pi's source of truth), and
 * the /tree navigation aborts if a restore fails rather than landing you in a
 * conversation point that matches none of your files.
 *
 * Checkpoints are best-effort: when jj is unavailable or the working directory
 * is not a jj repo, every command silently no-ops and navigation proceeds
 * unchanged.
 *
 * Derived from [manojlds/pi-jj `src/runtime.ts`](https://github.com/manojlds/pi-jj/blob/main/src/runtime.ts)
 * (MIT, Copyright (c) 2026 manojlds) — the checkpoint capture/persist/restore
 * pattern, trimmed to a /tree-only file restore with no settings, status bar, or
 * stacked-PR flow.
 * Also adapted from [earendil-works/pi
 * `examples/extensions/git-checkpoint.ts`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/examples/extensions/git-checkpoint.ts)
 * (MIT, Copyright (c) 2026 Earendil Inc.) — the turn-start snapshot and
 * navigation-time restore skeleton, ported from git stash to jj.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const CHECKPOINT_ENTRY_TYPE = "checkpoint";
const RESTORE_ENTRY_TYPE = "checkpoint-restore";

interface Checkpoint {
	/** User entry that started the turn — the session-side anchor. */
	entryId: string;
	/** Immutable commit_id of `@` at snapshot time — the file-state anchor. */
	revision: string;
	/** Stable change_id (survives rewrites) — used for labels and display. */
	changeId: string;
	changeIdShort: string;
	timestamp: number;
	sessionId: string;
}

type PendingCheckpoint = Omit<Checkpoint, "entryId" | "sessionId">;

export default function checkpointExtension(pi: ExtensionAPI) {
	const checkpoints = new Map<string, Checkpoint>();
	let isJjRepo = false;
	let sessionId: string | null = null;
	let pending: PendingCheckpoint | null = null;

	async function detectJjRepo(): Promise<boolean> {
		try {
			const result = await pi.exec("jj", ["root"]);
			return result.code === 0;
		} catch {
			return false;
		}
	}

	function nearestUserEntry(ctx: ExtensionContext) {
		const leafId = ctx.sessionManager.getLeafId();
		if (!leafId) return null;
		const branch = ctx.sessionManager.getBranch(leafId);
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i];
			if (entry?.type === "message" && entry.message?.role === "user") return entry;
		}
		return null;
	}

	function rebuildCheckpoints(ctx: ExtensionContext): void {
		checkpoints.clear();
		for (const entry of ctx.sessionManager.getEntries()) {
			if (entry.type !== "custom" || entry.customType !== CHECKPOINT_ENTRY_TYPE) continue;
			const data = entry.data as Partial<Checkpoint> | undefined;
			if (!data?.entryId || !data?.revision || !data?.timestamp || !data?.sessionId) continue;
			if (sessionId && data.sessionId && data.sessionId !== sessionId) continue;
			checkpoints.set(data.entryId, {
				entryId: data.entryId,
				revision: data.revision,
				changeId: typeof data.changeId === "string" ? data.changeId : "",
				changeIdShort: typeof data.changeIdShort === "string" ? data.changeIdShort : "",
				timestamp: data.timestamp,
				sessionId: data.sessionId,
			});
		}
	}

	async function captureSnapshot(): Promise<PendingCheckpoint | null> {
		try {
			const result = await pi.exec("jj", [
				"log", "-r", "@", "--no-graph", "-T",
				'commit_id ++ "\\n" ++ change_id ++ "\\n" ++ change_id.short()',
			]);
			if (result.code !== 0) return null;
			const lines = result.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
			if (lines.length < 3) return null;
			return {
				revision: lines[0],
				changeId: lines[1],
				changeIdShort: lines[2],
				timestamp: Date.now(),
			};
		} catch {
			return null;
		}
	}

	function resolveCheckpoint(entryId: string, ctx: ExtensionContext): Checkpoint | null {
		const direct = checkpoints.get(entryId);
		if (direct) return direct;
		const branch = ctx.sessionManager.getBranch(entryId);
		for (let i = branch.length - 1; i >= 0; i--) {
			const checkpoint = checkpoints.get(branch[i]?.id ?? "");
			if (checkpoint) return checkpoint;
		}
		return null;
	}

	pi.on("session_start", async (_event, ctx) => {
		sessionId = ctx.sessionManager.getSessionId();
		isJjRepo = await detectJjRepo();
		rebuildCheckpoints(ctx);
	});

	pi.on("turn_start", async (event) => {
		if (event.turnIndex !== 0) return;
		if (!isJjRepo) {
			isJjRepo = await detectJjRepo();
			if (!isJjRepo) return;
		}
		pending = await captureSnapshot();
	});

	pi.on("turn_end", async (event, ctx) => {
		if (event.turnIndex !== 0) return;
		if (!pending) return;
		const snapshot = pending;
		pending = null;

		const userEntry = nearestUserEntry(ctx);
		if (!userEntry) return;

		const checkpoint: Checkpoint = {
			entryId: userEntry.id,
			...snapshot,
			sessionId: sessionId ?? "",
		};
		checkpoints.set(userEntry.id, checkpoint);

		pi.appendEntry(CHECKPOINT_ENTRY_TYPE, checkpoint);

		const existing = ctx.sessionManager.getLabel(userEntry.id);
		if (!existing || existing.startsWith("jj:")) {
			pi.setLabel(userEntry.id, `jj:${checkpoint.changeIdShort}`);
		}
	});

	pi.on("session_before_tree", async (event, ctx) => {
		if (!ctx.hasUI) return;
		if (!isJjRepo) {
			isJjRepo = await detectJjRepo();
			if (!isJjRepo) return;
		}

		const checkpoint = resolveCheckpoint(event.preparation.targetId, ctx);
		if (!checkpoint) return;

		const choice = await ctx.ui.select("Restore code state?", [
			`Restore to snapshot (${checkpoint.changeIdShort})`,
			"Keep current files",
		]);

		if (!choice?.startsWith("Restore")) return;

		try {
			const result = await pi.exec("jj", ["restore", "--from", checkpoint.revision]);
			if (result.code !== 0) {
				const detail = result.stderr.trim() || result.stdout.trim() || "unknown error";
				ctx.ui.notify(`Failed to restore code to snapshot: ${detail}`, "error");
				return { cancel: true };
			}

			pi.appendEntry(RESTORE_ENTRY_TYPE, {
				checkpointEntryId: checkpoint.entryId,
				targetEntryId: event.preparation.targetId,
				revision: checkpoint.revision,
				changeIdShort: checkpoint.changeIdShort,
				timestamp: Date.now(),
				sessionId: sessionId ?? "",
			});
			ctx.ui.notify(`Restored code to snapshot ${checkpoint.changeIdShort}`, "info");
		} catch (err) {
			ctx.ui.notify(`Failed to restore code to snapshot: ${err instanceof Error ? err.message : String(err)}`, "error");
			return { cancel: true };
		}
	});
}
