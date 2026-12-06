/**
 * Loop status line and stop/review notices.
 *
 * Both are pure projections of loop state: the footer line is rebuilt only
 * when state changes (there is no ticker), and a notice exists only for a
 * loop that has stopped or reached review. A continuing turn is silent.
 */

import { criterionDone, doneCount, statusLabel, stopReasonLabel, type LoopState } from "./state.ts";

/** Footer status id; one slot per extension. */
export const LOOP_STATUS_ID = "loop";

export interface LoopNotice {
	message: string;
	level: "info" | "warning";
}

/** Latest result across the checks that still matter for a one-line summary. */
function lastCheckLabel(loop: LoopState): string {
	const checks = loop.criteria.filter((criterion) => criterion.kind === "check");
	if (checks.length === 0) return "no checks";
	const pending = checks.filter((criterion) => !criterionDone(criterion));
	if (pending.length === 0) return "checks pass";
	const latest = pending.reduce<LoopState["criteria"][number] | undefined>((best, criterion) => {
		const at = criterion.lastCheck?.at ?? 0;
		return !best || at >= (best.lastCheck?.at ?? 0) ? criterion : best;
	}, undefined);
	if (!latest?.lastCheck) return "checks pending";
	if (latest.lastCheck.timedOut === true) return "check timed out";
	return `check exit ${latest.lastCheck.exitCode}`;
}

/** Footer text: `name · status · turn/criteria · last check`. */
export function loopStatusLine(loop: LoopState, name = loop.name): string {
	const head = [name, statusLabel(loop.status), `turn ${loop.turn}/${loop.brakes.maxTurns}`];
	if (loop.criteria.length === 0) return [...head, "no criteria yet"].join(" · ");
	return [...head, `${doneCount(loop)}/${loop.criteria.length} met`, lastCheckLabel(loop)].join(" · ");
}

/** Notification for a terminal state; `null` while the loop is still going. */
export function loopNotice(loop: LoopState): LoopNotice | null {
	const name = loop.name;
	const done = `${doneCount(loop)}/${loop.criteria.length} criteria`;
	switch (loop.status) {
		case "ready_for_review":
			return {
				message: `Loop ${name} is ready for review (${done}). /loop approve or /loop resume.`,
				level: "info",
			};
		case "paused":
			return {
				message: `Loop ${name} paused: ${loop.stopReason ? stopReasonLabel(loop.stopReason) : "stopped"}${loop.stopDetail ? ` — ${loop.stopDetail}` : ""}. /loop resume to continue.`,
				level: loop.stopReason === "aborted" || loop.stopReason === "follow_up" ? "info" : "warning",
			};
		case "stopped":
			return {
				message: `Loop ${name} stopped: ${loop.stopReason ? stopReasonLabel(loop.stopReason) : "stopped"}${loop.stopDetail ? ` — ${loop.stopDetail}` : ""}. /loop resume to continue.`,
				level: "warning",
			};
		default:
			return null;
	}
}
