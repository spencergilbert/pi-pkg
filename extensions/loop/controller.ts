/**
 * Keep-going controller: pure decisions and prompt text.
 *
 * The event wiring in `index.ts` owns side effects; everything here answers
 * three questions from data alone:
 *
 *   - did this run make progress? (feeds the no-progress brake)
 *   - should the loop continue, stop, or pause at the settle boundary?
 *   - what do the model-facing continuation prompt, system section, and
 *     context filter look like?
 *
 * The system section is derived only from the frozen contract (name, request,
 * criteria definitions). Turn counters, check results, and progress are
 * deliberately absent so the section stays stable across turns and Pi's
 * section diff never invalidates the prompt cache for ordinary progress.
 */

import {
	applyDelta,
	criterionDone,
	doneCount,
	LOOP_UI_MESSAGE_TYPE,
	type LoopCriterion,
	type LoopDelta,
	type LoopState,
	type LoopStopReason,
} from "./state.ts";
import { loopNotice, type LoopNotice } from "./status.ts";
import type { CheckTransition } from "./checks.ts";

export const LOOP_PLAN_MESSAGE_TYPE = "loop-plan";
export const LOOP_CONTINUATION_MESSAGE_TYPE = "loop-continuation";

/** Keep the injected prompt roughly ten lines plus check tails. */
export const CONTINUATION_TAIL_LINES = 20;

export type AgentOutcome = "completed" | "aborted" | "error";

export type { LoopNotice };

export interface SettleInput {
	outcome: AgentOutcome;
	/** Human messages queued while the run was finishing. */
	pendingMessages: number;
	/** Loop state when the run started, for progress comparison. */
	baseline?: LoopState;
	/** Criteria after this settle's checks, or absent when no check ran. */
	criteria?: LoopCriterion[];
	/** Status implied by the check results. */
	transition?: CheckTransition | null;
	/** Tool calls executed during the run; fallback progress signal. */
	toolCalls: number;
	now?: number;
}

export interface SettlePlan {
	state: LoopState;
	delta: LoopDelta;
	continuation: boolean;
	notice?: LoopNotice;
}

export function escapeXmlText(input: string): string {
	return input.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** Contract-only signature: stable across turns while the contract holds. */
export function contractSignature(loop: LoopState): string {
	return JSON.stringify({
		name: loop.name,
		request: loop.request,
		criteria: loop.criteria.map((criterion) => ({
			id: criterion.id,
			text: criterion.text,
			kind: criterion.kind,
			check: criterion.check ?? "",
		})),
	});
}

/**
 * Progress signature: criterion outcomes plus what the model reported. Check
 * duration, timestamps, and fingerprints are excluded so a cached rerun or an
 * identical failure does not look like progress.
 */
export function progressSignature(loop: LoopState): string {
	const criteria = loop.criteria.map((criterion) => ({
		id: criterion.id,
		met: criterion.met,
		approved: criterion.approved === true,
		exitCode: criterion.lastCheck?.exitCode ?? null,
		digest: criterion.lastCheck?.digest ?? "",
	}));
	return JSON.stringify({
		criteria,
		summary: loop.progress.summary,
		files: [...loop.progress.files].sort(),
		doneClaim: loop.progress.doneClaim,
	});
}

/**
 * Ready for review means every check criterion passes and, when the contract
 * has judged criteria, the model has claimed the request is done. A claim
 * never approves a judged criterion: the human does that at `/loop approve`.
 */
export function reviewReady(criteria: LoopCriterion[], doneClaim: boolean): boolean {
	if (criteria.length === 0) return false;
	if (!criteria.every((criterion) => criterion.kind !== "check" || criterionDone(criterion))) return false;
	return !criteria.some((criterion) => criterion.kind === "judged") || doneClaim;
}

/**
 * A turn progressed when a criterion outcome or reported progress changed.
 * For judged-only loops, tool activity is the fallback signal; for check
 * loops, unchanged check output means no progress even if the model read
 * files, and the identical-failure brake owns the repeated case.
 */
export function turnMadeProgress(
	baseline: LoopState,
	after: LoopState,
	toolCalls: number,
): boolean {
	if (progressSignature(baseline) !== progressSignature(after)) return true;
	const hasChecks = after.criteria.some((criterion) => criterion.kind === "check" && !!criterion.check);
	return !hasChecks && toolCalls > 0;
}

function checkTailLines(tail: string | undefined): string[] {
	if (!tail) return [];
	const lines = tail.split("\n");
	return lines.slice(-CONTINUATION_TAIL_LINES);
}

/** Injected after a completed run that should keep going. */
export function continuationPrompt(loop: LoopState): string {
	const lines = [
		`Continue the loop "${loop.name}".`,
		"",
		"<untrusted_loop_request>",
		escapeXmlText(loop.request),
		"</untrusted_loop_request>",
		"",
		`Turn ${loop.turn} / ${loop.brakes.maxTurns} — ${doneCount(loop)}/${loop.criteria.length} criteria met.`,
		"Criteria:",
	];
	for (const criterion of loop.criteria) {
		const box = criterionDone(criterion) ? "x" : " ";
		const label = criterion.kind === "check" ? `check: ${criterion.check ?? criterion.text}` : `judged: ${criterion.text}`;
		lines.push(`- [${box}] ${label}`);
	}
	const failing = loop.criteria.filter(
		(criterion) => criterion.kind === "check" && !criterion.met && criterion.lastCheck !== undefined,
	);
	if (failing.length > 0) {
		lines.push("Failing checks:");
		for (const criterion of failing) {
			const tail = checkTailLines(criterion.lastCheck?.tail);
			const exit = criterion.lastCheck?.timedOut ? "timed out" : `exit ${criterion.lastCheck?.exitCode ?? "?"}`;
			lines.push(`${criterion.check ?? criterion.text} (${exit}):`);
			lines.push(...(tail.length > 0 ? tail : ["(no output)"]));
		}
	}
	lines.push(
		"Keep working toward the request; the harness continues the loop until the criteria pass. Only checks and the user mark criteria met.",
	);
	return lines.join("\n");
}

/**
 * System prompt section for the current contract. Null means remove the
 * section (no loop, or an approved one). No status, counters, or results:
 * the section changes only when the contract changes.
 */
export function loopPromptSection(loop: LoopState): string | null {
	// Outside draft and active the loop is not in progress and exposes no tools,
	// so a section describing work to do would only contradict get_loop.
	if (loop.status !== "draft" && loop.status !== "active") return null;
	const lines = [
		loop.status === "draft" ? `Loop "${loop.name}" is being drafted.` : `Loop "${loop.name}" is in progress.`,
		"",
		"Request:",
		`<untrusted_loop_request>${escapeXmlText(loop.request)}</untrusted_loop_request>`,
		"",
		"Criteria that define done:",
	];
	if (loop.criteria.length === 0) {
		lines.push("(criteria are still being proposed and need user approval)");
	} else {
		for (const criterion of loop.criteria) {
			const detail =
				criterion.kind === "check" && criterion.check
					? ` (command: ${criterion.check})`
					: "";
			lines.push(`${criterion.kind === "check" ? "check" : "judged"}: ${criterion.text}${detail}`);
		}
	}
	lines.push(
		"",
		"The harness runs check criteria and keeps the loop going until they pass; only checks and the user mark criteria met.",
	);
	return lines.join("\n");
}

/**
 * Merge check results onto the live criteria by id: a `/loop edit` that landed
 * while the checks ran wins, and its criteria are the ones settled.
 */
export function applyCheckResults(live: LoopCriterion[], checked: LoopCriterion[]): LoopCriterion[] {
	const byId = new Map(checked.map((criterion) => [criterion.id, criterion]));
	return live.map((criterion) => {
		const result = byId.get(criterion.id);
		if (result === undefined) return criterion;
		// An edit keeps the id but resets the result, so the definition has to
		// match for the result to describe this criterion. Inheriting it would
		// let an edited command reach ready_for_review on a check that never ran.
		if (result.kind !== criterion.kind || result.text !== criterion.text || result.check !== criterion.check) {
			return { ...criterion, met: false, lastCheck: undefined };
		}
		return { ...criterion, met: result.met, lastCheck: result.lastCheck };
	});
}

/** A message the context filter understands; session messages are structurally compatible. */
export interface LoopContextMessage {
	customType?: string;
	details?: unknown;
}

function messageLoopId(message: LoopContextMessage): string | undefined {
	const details = message.details;
	if (!details || typeof details !== "object" || Array.isArray(details)) return undefined;
	const loopId = (details as { loopId?: unknown }).loopId;
	return typeof loopId === "string" ? loopId : undefined;
}

/**
 * Drop loop UI messages, every planning prompt except the draft's newest, and
 * every continuation except the current loop's newest.
 */
export function filterLoopContext<T>(messages: T[], loop: LoopState | null): T[] {
	const custom = (message: T): LoopContextMessage => message as unknown as LoopContextMessage;
	let lastPlanIndex = -1;
	let lastContinuationIndex = -1;
	for (let i = 0; i < messages.length; i++) {
		const message = custom(messages[i]);
		const loopId = messageLoopId(message);
		if (loop?.status === "draft" && message.customType === LOOP_PLAN_MESSAGE_TYPE && loopId === loop.id) {
			lastPlanIndex = i;
		}
		if (loop !== null && message.customType === LOOP_CONTINUATION_MESSAGE_TYPE && loopId === loop.id) {
			lastContinuationIndex = i;
		}
	}
	return messages.filter((raw, index) => {
		const message = custom(raw);
		if (message.customType === LOOP_UI_MESSAGE_TYPE) return false;
		if (message.customType === LOOP_PLAN_MESSAGE_TYPE) {
			return loop?.status === "draft" && messageLoopId(message) === loop.id && index === lastPlanIndex;
		}
		if (message.customType === LOOP_CONTINUATION_MESSAGE_TYPE) {
			// Only an active loop is told to keep going: a paused, stopped, or
			// review-ready loop must not carry "the harness continues" into its
			// next turn, and a continuation queued just before a pause must not
			// start one more.
			return loop !== null && loop.status === "active" && messageLoopId(message) === loop.id && index === lastContinuationIndex;
		}
		return true;
	});
}

function pausePlan(loop: LoopState, reason: LoopStopReason, detail: string, now: number): SettlePlan {
	const delta: LoopDelta = {
		status: "paused",
		stopReason: reason,
		stopDetail: detail,
		updatedAt: now,
	};
	const state = applyDelta(loop, delta);
	return { state, delta, continuation: false, notice: loopNotice(state) ?? undefined };
}

/**
 * Decide what a finished run means. Checks have already run (when applicable)
 * and their criteria and transition are supplied. The returned delta is the
 * entry to persist; `state` is the same delta applied.
 */
export function planSettle(loop: LoopState, input: SettleInput): SettlePlan {
	const now = input.now ?? Date.now();

	if (input.outcome === "aborted") return pausePlan(loop, "aborted", "the run was aborted", now);
	if (input.outcome === "error") return pausePlan(loop, "error", "the run ended with an error", now);
	if (input.pendingMessages > 0) return pausePlan(loop, "follow_up", "a user follow-up is queued", now);
	if (loop.progress.needsInput) return pausePlan(loop, "follow_up", "the model asked for input", now);

	const criteria = input.criteria ?? loop.criteria;
	const baseline = input.baseline ?? loop;
	const turn = loop.turn + 1;
	const progressed = turnMadeProgress(baseline, { ...loop, criteria }, input.toolCalls);
	const idleTurns = progressed ? 0 : loop.progress.idleTurns + 1;
	const delta: LoopDelta = {
		turn,
		criteria,
		progress: { ...loop.progress, idleTurns, updatedAt: now },
		updatedAt: now,
	};

	const allDone = reviewReady(criteria, loop.progress.doneClaim);
	if (allDone) {
		delta.status = "ready_for_review";
		delta.stopReason = null;
		delta.stopDetail = null;
	} else if (input.transition?.status === "stopped") {
		delta.status = "stopped";
		delta.stopReason = input.transition.stopReason ?? "repeated_failure";
		delta.stopDetail = input.transition.stopDetail ?? null;
	} else if (turn >= loop.brakes.maxTurns) {
		delta.status = "stopped";
		delta.stopReason = "turn_cap";
		delta.stopDetail = `reached ${loop.brakes.maxTurns} turns`;
	} else if (idleTurns >= loop.brakes.noProgressTurns) {
		delta.status = "stopped";
		delta.stopReason = "no_progress";
		delta.stopDetail = `${idleTurns} turns without progress`;
	} else {
		delta.status = "active";
		delta.stopReason = null;
		delta.stopDetail = null;
		delta.continuationCount = loop.continuationCount + 1;
	}

	const state = applyDelta(loop, delta);
	return {
		state,
		delta,
		continuation: state.status === "active",
		notice: state.status === "active" ? undefined : (loopNotice(state) ?? undefined),
	};
}
