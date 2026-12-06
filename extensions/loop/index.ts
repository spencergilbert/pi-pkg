/**
 * Loop extension - keep going until the request is reviewable
 *
 * A loop is a durable contract for one request: the request itself, the
 * criteria that define "done", the evidence gathered while working, and the
 * brake state. It replaces free-form continuation with a record you can
 * inspect, pause, resume, and eventually approve.
 *
 * Session entries are canonical and branch-aware; `.pi/loop/` is a mirror for
 * inspection only. The model never writes state files, and starting a loop
 * never starts a turn.
 *
 * Usage:
 *   /loop                       show the current loop, or recent ones when idle
 *   /loop <request>             start a loop (a draft until criteria are approved)
 *   /loop pause                 stop continuing, keep state
 *   /loop resume                continue a paused, stopped, or review loop
 *   /loop clear                 remove the current loop
 *
 * Storage (under the resolved config dir, e.g. `.pi/loop/`):
 *   index.json                  [{ id, shortId, name, status, createdAt, updatedAt }]
 *   <shortId>/loop.json         mirror of the canonical state
 *   <shortId>/checks/           full output per check (written by later pieces)
 *
 * Both `loop/` and `plans/` are added to `<git-common-dir>/info/exclude`, so
 * runtime state never appears in `git status`.
 *
 * This is the state and persistence layer: it records the contract, mirrors
 * it, and reconstructs it from the active branch. Automatic continuation,
 * checks, and criteria proposals land in later pieces.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import {
	applyDelta,
	commandsFor,
	createLoop,
	isUnfinishedLoop,
	LOOP_ENTRY_TYPE,
	LOOP_STATE_VERSION,
	LOOP_UI_MESSAGE_TYPE,
	metCount,
	reduceLoopEntries,
	statusHint,
	statusLabel,
	stopReasonLabel,
	type LoopEntryAction,
	type LoopEntryData,
	type LoopState,
} from "./state.ts";
import { deleteLoopMirror, ensureLoopExcludes, recentLoops, writeLoopMirror } from "./storage.ts";

const RECENT_LOOP_LIMIT = 5;

const LOOP_USAGE = [
	"Usage:",
	"  /loop                       show the current loop",
	"  /loop <request>             start a loop (a draft until criteria are approved)",
	"  /loop pause                 stop continuing, keep state",
	"  /loop resume                continue a paused, stopped, or review loop",
	"  /loop clear                 remove the current loop",
].join("\n");

type LoopVerb = "status" | "pause" | "resume" | "clear" | "start";

interface LoopCommandRequest {
	verb: LoopVerb;
	request: string;
}

const SUBCOMMANDS = new Set<LoopVerb>(["status", "pause", "resume", "clear"]);

function parseLoopArgs(args: string): LoopCommandRequest {
	const trimmed = args.trim();
	if (!trimmed) return { verb: "status", request: "" };
	const match = /^(\S+)/.exec(trimmed);
	const word = (match?.[1] ?? "").toLowerCase();
	const rest = trimmed.slice(match?.[1].length ?? 0).trim();
	if (SUBCOMMANDS.has(word as LoopVerb)) return { verb: word as LoopVerb, request: rest };
	return { verb: "start", request: trimmed };
}

function formatTimestamp(ms: number): string {
	const date = new Date(ms);
	const pad = (value: number) => String(value).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Goal state still lives in its own entries; a live goal owns the session. */
function hasUnfinishedGoal(ctx: ExtensionContext): boolean {
	let status: string | undefined;
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type !== "custom" || entry.customType !== "goal") continue;
		const data = entry.data as { goal?: { status?: string } | null } | undefined;
		status = data?.goal?.status ?? undefined;
	}
	return status !== undefined && status !== "complete";
}

export default function loopExtension(pi: ExtensionAPI) {
	let loop: LoopState | null = null;
	const excludesEnsured = new Set<string>();
	let storageWarned = false;

	function warnStorage(ctx: ExtensionContext, error: unknown): void {
		if (storageWarned) return;
		storageWarned = true;
		const message = error instanceof Error ? error.message : String(error);
		ctx.ui.notify(`loop: could not write the state mirror: ${message}`, "error");
	}

	function ensureExcludes(ctx: ExtensionContext): void {
		if (excludesEnsured.has(ctx.cwd)) return;
		excludesEnsured.add(ctx.cwd);
		try {
			ensureLoopExcludes(ctx.cwd);
		} catch {
			// No git, a read-only checkout, or git unavailable: state still lives
			// in the session, so this is not fatal.
		}
	}

	function appendEntry(action: LoopEntryAction, data: Omit<LoopEntryData, "version" | "action"> = {}): void {
		pi.appendEntry(LOOP_ENTRY_TYPE, {
			version: LOOP_STATE_VERSION,
			action,
			...data,
		} satisfies LoopEntryData);
	}

	function mirrorCurrent(ctx: ExtensionContext): void {
		if (!loop) return;
		try {
			writeLoopMirror(ctx.cwd, loop);
		} catch (error) {
			warnStorage(ctx, error);
		}
	}

	function reconstruct(ctx: ExtensionContext): void {
		loop = reduceLoopEntries(ctx.sessionManager.getBranch());
		ensureExcludes(ctx);
		mirrorCurrent(ctx);
	}

	function showMessage(content: string): void {
		pi.sendMessage({ customType: LOOP_UI_MESSAGE_TYPE, content, display: true }, { triggerTurn: false });
	}

	/** Append ` (shortId)` only when another recorded loop shares the name. */
	function displayName(ctx: ExtensionContext, state: LoopState): string {
		const shared = recentLoops(ctx.cwd, Number.MAX_SAFE_INTEGER).some(
			(entry) => entry.id !== state.id && entry.name === state.name,
		);
		return shared ? `${state.name} (${state.shortId})` : state.name;
	}

	function summary(ctx: ExtensionContext, state: LoopState): string {
		const lines = [
			`Loop ${displayName(ctx, state)}`,
			`Status: ${statusLabel(state.status)} — ${statusHint(state)}`,
			`Request: ${state.request}`,
			`Criteria: ${metCount(state)}/${state.criteria.length} met`,
			`Turn: ${state.turn} / ${state.brakes.maxTurns}`,
		];
		for (const criterion of state.criteria) {
			const mark = criterion.met ? "x" : " ";
			const label =
				criterion.kind === "check" ? `check: ${criterion.check ?? criterion.text}` : `judged: ${criterion.text}`;
			lines.push(`  [${mark}] ${label}`);
		}
		if (state.progress.summary) lines.push(`Progress: ${state.progress.summary}`);
		if (state.status === "stopped" && state.stopReason) {
			lines.push(`Stopped: ${stopReasonLabel(state.stopReason)}${state.stopDetail ? ` — ${state.stopDetail}` : ""}`);
		}
		lines.push("", commandsFor(state));
		return lines.join("\n");
	}

	function showSummary(ctx: ExtensionContext): void {
		if (loop) {
			showMessage(summary(ctx, loop));
			return;
		}
		const recent = recentLoops(ctx.cwd, RECENT_LOOP_LIMIT);
		if (recent.length === 0) {
			showMessage(`No loop is active.\n\n${LOOP_USAGE}`);
			return;
		}
		const lines = ["No loop is active.", "", "Recent loops:"];
		for (const entry of recent) {
			lines.push(`  ${entry.name} (${entry.shortId}) — ${statusLabel(entry.status)} — ${formatTimestamp(entry.updatedAt)}`);
		}
		lines.push("", LOOP_USAGE);
		showMessage(lines.join("\n"));
	}

	function setStatus(ctx: ExtensionContext, status: LoopState["status"]): void {
		if (!loop) return;
		loop = {
			...loop,
			status,
			stopReason: status === "active" ? undefined : loop.stopReason,
			stopDetail: status === "active" ? undefined : loop.stopDetail,
			updatedAt: Date.now(),
		};
		appendEntry("set", { loopId: loop.id, loop });
		mirrorCurrent(ctx);
		showMessage(summary(ctx, loop));
	}

	function startLoop(ctx: ExtensionContext, request: string): void {
		if (hasUnfinishedGoal(ctx)) {
			showMessage("A goal is still unfinished in this session. Complete or clear /goal before starting a loop.");
			return;
		}
		if (loop && isUnfinishedLoop(loop)) {
			showMessage(
				`An unfinished loop already exists: ${displayName(ctx, loop)} (${statusLabel(loop.status)}).\n\nRun /loop clear first.`,
			);
			return;
		}
		let next: LoopState;
		try {
			next = createLoop(request);
		} catch (error) {
			showMessage(error instanceof Error ? error.message : String(error));
			return;
		}
		loop = next;
		appendEntry("set", { loopId: next.id, loop: next });
		mirrorCurrent(ctx);
		showMessage(summary(ctx, next));
	}

	pi.on("session_start", async (_event, ctx) => {
		reconstruct(ctx);
	});

	pi.on("session_tree", async (_event, ctx) => {
		reconstruct(ctx);
	});

	// Status output is for the user, not the model.
	pi.on("context", async (event) => ({
		messages: event.messages.filter(
			(message) => (message as { customType?: string }).customType !== LOOP_UI_MESSAGE_TYPE,
		),
	}));

	// Turn accounting. Continuation itself lands with the controller; this
	// keeps the counter honest for user-driven turns on an active loop.
	pi.on("agent_end", async (_event, ctx) => {
		if (!loop || loop.status !== "active") return;
		loop = applyDelta(loop, { turn: loop.turn + 1, updatedAt: Date.now() });
		appendEntry("delta", { loopId: loop.id, delta: { turn: loop.turn, updatedAt: loop.updatedAt } });
		mirrorCurrent(ctx);
	});

	pi.registerCommand("loop", {
		description: "Run a loop: a request with criteria and evidence until review",
		getArgumentCompletions: (prefix: string) => {
			const items = [
				{ value: "status", label: "status", description: "show the current loop" },
				{ value: "pause", label: "pause", description: "stop continuing, keep state" },
				{ value: "resume", label: "resume", description: "continue a paused or stopped loop" },
				{ value: "clear", label: "clear", description: "remove the current loop" },
			];
			const filtered = items.filter((item) => item.value.startsWith(prefix.trimStart()));
			return filtered.length > 0 ? filtered : null;
		},
		handler: async (args, ctx) => {
			ensureExcludes(ctx);
			const command = parseLoopArgs(args);
			switch (command.verb) {
				case "status":
					showSummary(ctx);
					return;
				case "pause": {
					if (!loop) {
						showMessage(`No loop is active.\n\n${LOOP_USAGE}`);
						return;
					}
					if (loop.status === "paused") {
						showMessage(`Loop ${displayName(ctx, loop)} is already paused.`);
						return;
					}
					if (loop.status !== "active") {
						showMessage(`Only an active loop can be paused; ${displayName(ctx, loop)} is ${statusLabel(loop.status)}.`);
						return;
					}
					setStatus(ctx, "paused");
					return;
				}
				case "resume": {
					if (!loop) {
						showMessage(`No loop is active.\n\n${LOOP_USAGE}`);
						return;
					}
					if (loop.status === "active") {
						showMessage(`Loop ${displayName(ctx, loop)} is already active.`);
						return;
					}
					if (loop.status === "approved") {
						showMessage(`Loop ${displayName(ctx, loop)} is already approved; start a new loop instead.`);
						return;
					}
					if (loop.status === "draft") {
						showMessage(
							`Loop ${displayName(ctx, loop)} is a draft: it has no approved criteria yet, so there is nothing to resume.`,
						);
						return;
					}
					setStatus(ctx, "active");
					return;
				}
				case "clear": {
					if (!loop) {
						showMessage(`No loop to clear.\n\n${LOOP_USAGE}`);
						return;
					}
					const cleared = loop;
					loop = null;
					appendEntry("clear", { loopId: cleared.id, loop: null });
					try {
						deleteLoopMirror(ctx.cwd, cleared);
					} catch (error) {
						warnStorage(ctx, error);
					}
					showMessage(`Loop ${displayName(ctx, cleared)} cleared.`);
					return;
				}
				case "start":
					startLoop(ctx, command.request);
					return;
			}
		},
	});
}
