/**
 * Loop status line and stop/review notices.
 *
 * Both are pure projections: the footer line is rebuilt when state changes,
 * and only while checks are actually running does the extension tick once a
 * second to keep the elapsed timer moving. A notice exists only for a loop
 * that has stopped or reached review; a continuing turn is silent.
 *
 * The formatter returns plain segments with a tone, so the same line can be
 * rendered with the active theme in the TUI and with no styling elsewhere.
 */

import {
	criterionDone,
	doneCount,
	statusLabel,
	stopReasonLabel,
	type LoopState,
	type LoopStatus,
} from "./state.ts";

/** Footer status id; one slot per extension. */
export const LOOP_STATUS_ID = "loop";

/** Theme foreground tokens the footer uses; all are valid `theme.fg()` keys. */
export type StatusTone = "accent" | "success" | "warning" | "error" | "muted" | "dim";

export interface StatusSegment {
	text: string;
	tone: StatusTone;
	bold?: boolean;
}

export interface LoopNotice {
	message: string;
	level: "info" | "warning";
}

/** Transient check runner activity; lives in the extension closure, not state. */
export interface LoopCheckActivity {
	completed: number;
	total: number;
	/** Label of the command currently running, if any. */
	current?: string;
	startedAt: number;
}

function oneLineLabel(text: string, maxChars = 48): string {
	const clean = text.replace(/\s+/g, " ").trim();
	if (!clean) return "check";
	const chars = [...clean];
	return chars.length > maxChars ? `${chars.slice(0, maxChars - 1).join("")}…` : clean;
}

/** Short elapsed clock for the running-check segment: `0s`, `12s`, `1m 05s`. */
export function formatElapsed(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
}

function checkActivitySegment(activity: LoopCheckActivity, now: number): StatusSegment {
	const elapsed = formatElapsed(now - activity.startedAt);
	if (activity.current) {
		const index = Math.min(activity.total, activity.completed + 1);
		return {
			text: `running check ${index}/${activity.total}: ${oneLineLabel(activity.current)} (${elapsed})`,
			tone: "accent",
		};
	}
	return { text: `running checks ${activity.completed}/${activity.total} (${elapsed})`, tone: "accent" };
}

function statusTone(status: LoopStatus): StatusTone {
	switch (status) {
		case "draft":
			return "muted";
		case "active":
			return "accent";
		case "paused":
			return "warning";
		case "stopped":
			return "error";
		case "ready_for_review":
		case "approved":
			return "success";
	}
}

/** Shape carries the state, so the footer reads at a glance. */
function statusIcon(status: LoopStatus): string {
	switch (status) {
		case "draft":
			return "○";
		case "active":
			return "●";
		case "paused":
			return "◐";
		case "stopped":
			return "■";
		case "ready_for_review":
			return "◆";
		case "approved":
			return "✔";
	}
}

/** Latest result across the checks that still matter for a one-line summary. */
function lastCheckSegment(loop: LoopState): StatusSegment {
	const checks = loop.criteria.filter((criterion) => criterion.kind === "check");
	if (checks.length === 0) return { text: "no checks", tone: "dim" };
	const pending = checks.filter((criterion) => !criterionDone(criterion));
	if (pending.length === 0) return { text: "checks pass", tone: "success" };
	const latest = pending.reduce<LoopState["criteria"][number] | undefined>((best, criterion) => {
		const at = criterion.lastCheck?.at ?? 0;
		return !best || at >= (best.lastCheck?.at ?? 0) ? criterion : best;
	}, undefined);
	if (!latest?.lastCheck) return { text: "checks pending", tone: "dim" };
	if (latest.lastCheck.timedOut === true) return { text: "check timed out", tone: "error" };
	return { text: `check exit ${latest.lastCheck.exitCode}`, tone: "error" };
}

/** Footer segments: `icon · name · status · turn/criteria · last check/running`. */
export function loopStatusSegments(
	loop: LoopState,
	name = loop.name,
	activity?: LoopCheckActivity,
	now = Date.now(),
): StatusSegment[] {
	const tone = statusTone(loop.status);
	const segments: StatusSegment[] = [
		{ text: statusIcon(loop.status), tone },
		{ text: name, tone: "accent", bold: true },
		{ text: statusLabel(loop.status), tone },
		{ text: `turn ${loop.turn}/${loop.brakes.maxTurns}`, tone: "dim" },
	];
	if (loop.criteria.length === 0) {
		segments.push({ text: "no criteria yet", tone: "muted" });
		return segments;
	}
	const allDone = doneCount(loop) === loop.criteria.length;
	segments.push({
		text: `${doneCount(loop)}/${loop.criteria.length} met`,
		tone: allDone ? "success" : "muted",
		bold: allDone,
	});
	segments.push(activity ? checkActivitySegment(activity, now) : lastCheckSegment(loop));
	return segments;
}

/** Plain line, for logs and tests that do not render a theme. */
export function loopStatusLine(
	loop: LoopState,
	name = loop.name,
	activity?: LoopCheckActivity,
	now = Date.now(),
): string {
	return loopStatusSegments(loop, name, activity, now)
		.map((segment) => segment.text)
		.join(" · ");
}

/** Notification for a terminal state; `null` while the loop is still going. */
export function loopNotice(loop: LoopState): LoopNotice | null {
	const name = loop.name;
	const done = `${doneCount(loop)}/${loop.criteria.length} criteria`;
	switch (loop.status) {
		case "ready_for_review":
			return {
				message: `${statusIcon(loop.status)} Loop ${name} is ready for review (${done}). /loop approve or /loop resume.`,
				level: "info",
			};
		case "paused":
			return {
				message: `${statusIcon(loop.status)} Loop ${name} paused: ${loop.stopReason ? stopReasonLabel(loop.stopReason) : "stopped"}${loop.stopDetail ? ` — ${loop.stopDetail}` : ""}. /loop resume to continue.`,
				level: loop.stopReason === "aborted" || loop.stopReason === "follow_up" ? "info" : "warning",
			};
		case "stopped":
			return {
				message: `${statusIcon(loop.status)} Loop ${name} stopped: ${loop.stopReason ? stopReasonLabel(loop.stopReason) : "stopped"}${loop.stopDetail ? ` — ${loop.stopDetail}` : ""}. /loop resume to continue.`,
				level: "warning",
			};
		default:
			return null;
	}
}
