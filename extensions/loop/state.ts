/**
 * Loop state model and pure reducers.
 *
 * A loop records one request, the criteria that define "done", and the
 * evidence gathered while working on it. The session log is canonical: user
 * actions append full `set` entries, per-turn changes append `delta` entries,
 * and reconstruction replays the active branch. Nothing here touches disk.
 */

import { randomUUID } from "node:crypto";

export const LOOP_STATE_VERSION = 1;
export const LOOP_ENTRY_TYPE = "loop";
export const LOOP_UI_MESSAGE_TYPE = "loop-ui";

export const DEFAULT_MAX_TURNS = 40;
export const DEFAULT_NO_PROGRESS_TURNS = 3;
export const DEFAULT_IDENTICAL_FAILURES = 3;
export const MAX_REQUEST_CHARS = 4_000;
export const MAX_NAME_CHARS = 60;
export const MAX_CRITERIA = 20;
export const MAX_REPORT_SUMMARY_CHARS = 500;
export const MAX_REPORT_FILES = 50;
const SLUG_MAX_CHARS = 40;

export type LoopStatus = "draft" | "active" | "paused" | "stopped" | "ready_for_review" | "approved";

export type LoopStopReason = "turn_cap" | "no_progress" | "repeated_failure" | "aborted" | "error" | "follow_up";

export type CriterionKind = "check" | "judged";

/** Latest harness-run check for a `check` criterion. */
export interface LoopCheckResult {
	at: number;
	exitCode: number;
	durationMs?: number;
	/** Digest of the command output, used to spot identical failures. */
	digest?: string;
	/** Tail of the output, enough to carry the failure into the next prompt. */
	tail?: string;
	/** Tree fingerprint the result was gathered at; results are cached on it. */
	fingerprint?: string;
	/** Consecutive failures with the same digest, feeding the failure brake. */
	identicalFailures?: number;
	/** The runner killed the command at its time limit. */
	timedOut?: boolean;
}

export interface LoopCriterion {
	id: string;
	text: string;
	kind: CriterionKind;
	/** Shell command for `check` criteria. */
	check?: string;
	/** Passed its last harness check. Only checks set this. */
	met: boolean;
	/** Human approval for `judged` criteria. Only the user sets this. */
	approved?: boolean;
	evidence?: string;
	lastCheck?: LoopCheckResult;
}

export interface LoopProgress {
	/** Short free-text summary from the last `report_loop` (or empty). */
	summary: string;
	files: string[];
	doneClaim: boolean;
	needsInput: boolean;
	/** Consecutive turns with no reported change; feeds the no-progress brake. */
	idleTurns: number;
	updatedAt: number;
}

/** Stop conditions. Wall clock is deliberately absent. */
export interface LoopBrakes {
	maxTurns: number;
	noProgressTurns: number;
	identicalFailures: number;
}

export interface LoopState {
	version: number;
	/** Immutable; carried in every state entry. */
	id: string;
	/** First 8 characters of `id`; used in paths. */
	shortId: string;
	name: string;
	request: string;
	status: LoopStatus;
	/** Epoch milliseconds. */
	createdAt: number;
	updatedAt: number;
	approvedAt?: number;
	turn: number;
	tokensUsed: number;
	continuationCount: number;
	criteria: LoopCriterion[];
	progress: LoopProgress;
	brakes: LoopBrakes;
	stopReason?: LoopStopReason;
	stopDetail?: string;
}

/**
 * Per-turn patch. Deliberately absolute rather than deep-merged: criteria are
 * replaced wholesale when they change, everything else is a scalar.
 */
export interface LoopDelta {
	turn?: number;
	tokensUsed?: number;
	continuationCount?: number;
	status?: LoopStatus;
	stopReason?: LoopStopReason | null;
	stopDetail?: string | null;
	criteria?: LoopCriterion[];
	progress?: LoopProgress;
	approvedAt?: number;
	updatedAt?: number;
}

export type LoopEntryAction = "set" | "delta" | "clear";

/** Custom session entry payload. */
export interface LoopEntryData {
	version: number;
	action: LoopEntryAction;
	loopId?: string;
	/** Full snapshot for `set`; null for `clear`. */
	loop?: LoopState | null;
	delta?: LoopDelta;
}

const STOP_REASONS: readonly LoopStopReason[] = [
	"turn_cap",
	"no_progress",
	"repeated_failure",
	"aborted",
	"error",
	"follow_up",
];

const STATUSES: readonly LoopStatus[] = ["draft", "active", "paused", "stopped", "ready_for_review", "approved"];

function asRecord(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function stringOrUndefined(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function nonEmpty(value: unknown): string | undefined {
	const text = stringOrUndefined(value)?.trim();
	return text ? text : undefined;
}

function nonNegativeInt(value: unknown, fallback: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	return Math.max(0, Math.floor(value));
}

function positiveIntOr(value: unknown, fallback: number): number {
	const parsed = nonNegativeInt(value, fallback);
	return parsed > 0 ? parsed : fallback;
}

function timestampOr(value: unknown, fallback: number): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return fallback;
	return Math.floor(value);
}

export function isLoopStatus(value: unknown): value is LoopStatus {
	return typeof value === "string" && (STATUSES as readonly string[]).includes(value);
}

export function isStopReason(value: unknown): value is LoopStopReason {
	return typeof value === "string" && (STOP_REASONS as readonly string[]).includes(value);
}

/**
 * Lowercase, ASCII alphanumeric words joined by single hyphens, at most 40
 * characters. Falls back to `loop` when nothing survives.
 */
export function slugify(request: string): string {
	const slug = request
		.normalize("NFKD")
		.replace(/\p{M}+/gu, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, SLUG_MAX_CHARS)
		.replace(/-+$/g, "");
	return slug || "loop";
}

export function validateRequest(request: string): string {
	const trimmed = request.trim();
	if (!trimmed) throw new Error("loop request must not be empty");
	if ([...trimmed].length > MAX_REQUEST_CHARS) {
		throw new Error(`loop request is too long: ${[...trimmed].length} characters (limit ${MAX_REQUEST_CHARS})`);
	}
	return trimmed;
}

export function validateLoopName(name: string): string {
	const trimmed = name.trim();
	if (!trimmed) throw new Error("loop name must not be empty");
	return trimmed.slice(0, MAX_NAME_CHARS);
}

export function emptyProgress(now = Date.now()): LoopProgress {
	return {
		summary: "",
		files: [],
		doneClaim: false,
		needsInput: false,
		idleTurns: 0,
		updatedAt: now,
	};
}

export function defaultBrakes(): LoopBrakes {
	return {
		maxTurns: DEFAULT_MAX_TURNS,
		noProgressTurns: DEFAULT_NO_PROGRESS_TURNS,
		identicalFailures: DEFAULT_IDENTICAL_FAILURES,
	};
}

export function normalizeCheckResult(value: unknown): LoopCheckResult | undefined {
	const raw = asRecord(value);
	if (!raw) return undefined;
	const exitCode = typeof raw.exitCode === "number" && Number.isFinite(raw.exitCode) ? Math.floor(raw.exitCode) : undefined;
	if (exitCode === undefined) return undefined;
	return {
		at: timestampOr(raw.at, Date.now()),
		exitCode,
		durationMs: raw.durationMs === undefined ? undefined : nonNegativeInt(raw.durationMs, 0),
		digest: nonEmpty(raw.digest),
		tail: stringOrUndefined(raw.tail),
		fingerprint: nonEmpty(raw.fingerprint),
		identicalFailures:
			typeof raw.identicalFailures === "number" ? nonNegativeInt(raw.identicalFailures, 0) : undefined,
		timedOut: raw.timedOut === true ? true : undefined,
	};
}

export function normalizeCriterion(value: unknown): LoopCriterion | null {
	const raw = asRecord(value);
	if (!raw) return null;
	const check = nonEmpty(raw.check);
	const text = nonEmpty(raw.text) ?? check;
	if (!text) return null;
	const kind: CriterionKind = raw.kind === "check" || (!raw.kind && check) ? "check" : "judged";
	const approved = typeof raw.approved === "boolean" ? raw.approved : undefined;
	const evidence = nonEmpty(raw.evidence);
	return {
		id: nonEmpty(raw.id) ?? randomUUID(),
		text,
		kind,
		check: kind === "check" ? check : undefined,
		met: raw.met === true,
		approved,
		evidence,
		lastCheck: normalizeCheckResult(raw.lastCheck),
	};
}

export function normalizeProgress(value: unknown, fallbackNow = Date.now()): LoopProgress {
	const raw = asRecord(value);
	if (!raw) return emptyProgress(fallbackNow);
	const files = Array.isArray(raw.files) ? raw.files.filter((file): file is string => typeof file === "string" && !!file.trim()) : [];
	return {
		summary: stringOrUndefined(raw.summary) ?? "",
		files,
		doneClaim: raw.doneClaim === true,
		needsInput: raw.needsInput === true,
		idleTurns: nonNegativeInt(raw.idleTurns, 0),
		updatedAt: timestampOr(raw.updatedAt, fallbackNow),
	};
}

/** What a working turn tells the harness through `report_loop`. */
export interface LoopReport {
	summary?: string;
	files?: string[];
	done?: boolean;
	needsInput?: boolean;
}

/**
 * Merge a report into progress. Files accumulate (newest last) and stay
 * deduplicated; a report never touches criterion state, which only checks and
 * the user may change.
 */
export function applyReport(loop: LoopState, report: LoopReport, now = Date.now()): LoopProgress {
	const files = [...loop.progress.files];
	for (const file of report.files ?? []) {
		const trimmed = file.trim();
		if (trimmed && !files.includes(trimmed)) files.push(trimmed);
	}
	return {
		...loop.progress,
		summary:
			report.summary === undefined
				? loop.progress.summary
				: [...report.summary.trim()].slice(0, MAX_REPORT_SUMMARY_CHARS).join(""),
		files: files.slice(0, MAX_REPORT_FILES),
		doneClaim: report.done ?? loop.progress.doneClaim,
		needsInput: report.needsInput ?? loop.progress.needsInput,
		updatedAt: now,
	};
}

export function normalizeBrakes(value: unknown): LoopBrakes {
	const raw = asRecord(value);
	const defaults = defaultBrakes();
	if (!raw) return defaults;
	return {
		maxTurns: positiveIntOr(raw.maxTurns, defaults.maxTurns),
		noProgressTurns: positiveIntOr(raw.noProgressTurns, defaults.noProgressTurns),
		identicalFailures: positiveIntOr(raw.identicalFailures, defaults.identicalFailures),
	};
}

/** Tolerant reconstruction: malformed state degrades instead of throwing. */
export function normalizeLoop(value: unknown, fallbackNow = Date.now()): LoopState | null {
	const raw = asRecord(value);
	if (!raw) return null;
	const request = stringOrUndefined(raw.request);
	if (request === undefined) return null;
	const id = nonEmpty(raw.id) ?? randomUUID();
	const createdAt = timestampOr(raw.createdAt, fallbackNow);
	const status = isLoopStatus(raw.status) ? raw.status : "draft";
	const name = nonEmpty(raw.name) ?? slugify(request);
	const criteria = Array.isArray(raw.criteria)
		? raw.criteria.map(normalizeCriterion).filter((criterion): criterion is LoopCriterion => criterion !== null)
		: [];
	// Invariant: a running loop always has an approved contract.
	const effectiveStatus = status === "active" && criteria.length === 0 ? "draft" : status;
	const stopReason = isStopReason(raw.stopReason) ? raw.stopReason : undefined;
	const approvedAt = raw.approvedAt === undefined ? undefined : timestampOr(raw.approvedAt, fallbackNow);
	return {
		version: LOOP_STATE_VERSION,
		id,
		shortId: id.slice(0, 8),
		name,
		request,
		status: effectiveStatus,
		createdAt,
		updatedAt: timestampOr(raw.updatedAt, createdAt),
		approvedAt,
		turn: nonNegativeInt(raw.turn, 0),
		tokensUsed: nonNegativeInt(raw.tokensUsed, 0),
		continuationCount: nonNegativeInt(raw.continuationCount, 0),
		criteria,
		progress: normalizeProgress(raw.progress, createdAt),
		brakes: normalizeBrakes(raw.brakes),
		// Pause records why it paused too; dropping it on reload loses the only
		// explanation the user gets for a loop that stopped mid-run.
		stopReason: effectiveStatus === "stopped" || effectiveStatus === "paused" ? stopReason : undefined,
		stopDetail: effectiveStatus === "stopped" || effectiveStatus === "paused" ? nonEmpty(raw.stopDetail) : undefined,
	};
}

/** A new loop is a draft unless the user supplied check criteria. */
export function createLoop(
	requestInput: string,
	options: { name?: string; checks?: string[]; maxTurns?: number; now?: number } = {},
): LoopState {
	const request = validateRequest(requestInput);
	const now = options.now ?? Date.now();
	const id = randomUUID();
	const criteria = criteriaFromChecks(options.checks ?? []);
	const maxTurns = options.maxTurns ?? DEFAULT_MAX_TURNS;
	if (!Number.isInteger(maxTurns) || maxTurns <= 0) {
		throw new Error(`loop max-turns must be a positive integer, got ${JSON.stringify(options.maxTurns)}`);
	}
	return {
		version: LOOP_STATE_VERSION,
		id,
		shortId: id.slice(0, 8),
		name: options.name === undefined ? slugify(request) : validateLoopName(options.name),
		request,
		status: criteria.length > 0 ? "active" : "draft",
		createdAt: now,
		updatedAt: now,
		turn: 0,
		tokensUsed: 0,
		continuationCount: 0,
		criteria,
		progress: emptyProgress(now),
		brakes: { ...defaultBrakes(), maxTurns },
	};
}

/**
 * Apply a per-turn delta. Fields omitted from the delta are preserved; the
 * result is a fresh object so callers can diff or compare freely.
 */
export function applyDelta(loop: LoopState, delta: LoopDelta, fallbackNow = Date.now()): LoopState {
	const next: LoopState = {
		...loop,
		criteria: loop.criteria,
		progress: { ...loop.progress, files: [...loop.progress.files] },
		brakes: { ...loop.brakes },
	};
	if (typeof delta.turn === "number" && Number.isFinite(delta.turn)) next.turn = Math.max(0, Math.floor(delta.turn));
	if (typeof delta.tokensUsed === "number" && Number.isFinite(delta.tokensUsed)) {
		next.tokensUsed = Math.max(0, Math.floor(delta.tokensUsed));
	}
	if (typeof delta.continuationCount === "number" && Number.isFinite(delta.continuationCount)) {
		next.continuationCount = Math.max(0, Math.floor(delta.continuationCount));
	}
	if (isLoopStatus(delta.status)) next.status = delta.status;
	if (delta.stopReason === null) next.stopReason = undefined;
	else if (isStopReason(delta.stopReason)) next.stopReason = delta.stopReason;
	if (delta.stopDetail === null) next.stopDetail = undefined;
	else if (typeof delta.stopDetail === "string") next.stopDetail = delta.stopDetail;
	if (Array.isArray(delta.criteria)) {
		next.criteria = delta.criteria.map(normalizeCriterion).filter((criterion): criterion is LoopCriterion => criterion !== null);
	}
	if (delta.progress) next.progress = normalizeProgress(delta.progress, next.progress.updatedAt);
	if (delta.approvedAt !== undefined) next.approvedAt = timestampOr(delta.approvedAt, next.updatedAt);
	next.updatedAt = timestampOr(delta.updatedAt, fallbackNow);
	return next;
}

/**
 * Replay the loop entries on one branch. `getBranch()` is the only correct
 * input: entries from abandoned branches describe alternative histories.
 */
export function reduceLoopEntries(
	entries: Iterable<{ type: string; customType?: string; data?: unknown }>,
): LoopState | null {
	let loop: LoopState | null = null;
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== LOOP_ENTRY_TYPE) continue;
		const data = asRecord(entry.data);
		if (!data) continue;
		const action = data.action;
		if (action === "clear") {
			if (!data.loopId || !loop || loop.id === data.loopId) loop = null;
			continue;
		}
		if (action === "set") {
			loop = normalizeLoop(data.loop);
			continue;
		}
		if (action !== "delta" || !loop) continue;
		if (typeof data.loopId !== "string" || data.loopId !== loop.id) continue;
		const delta = asRecord(data.delta);
		if (delta) loop = applyDelta(loop, delta as LoopDelta);
	}
	return loop;
}

/**
 * Resume is a human overriding a brake, so the brake that fired must not fire
 * again on the next settle: a turn-capped loop gets another window of the same
 * size (the counter is kept, so the footer still reads honestly), the
 * no-progress window restarts, and identical-failure streaks are cleared while
 * their evidence stays on `lastCheck`.
 */
export function resumeLoop(loop: LoopState, now = Date.now()): LoopState {
	const brakes =
		loop.stopReason === "turn_cap"
			? { ...loop.brakes, maxTurns: loop.turn + DEFAULT_MAX_TURNS }
			: loop.brakes;
	return {
		...loop,
		status: "active",
		brakes,
		criteria: loop.criteria.map((criterion) =>
			criterion.lastCheck?.identicalFailures
				? { ...criterion, lastCheck: { ...criterion.lastCheck, identicalFailures: 0 } }
				: criterion,
		),
		progress: { ...loop.progress, idleTurns: 0, doneClaim: false, needsInput: false, updatedAt: now },
		stopReason: undefined,
		stopDetail: undefined,
		updatedAt: now,
	};
}

/** `approved` is the only terminal success state; everything else needs review. */
export function isUnfinishedLoop(loop: LoopState): boolean {
	return loop.status !== "approved";
}

export function metCount(loop: LoopState): number {
	return loop.criteria.filter((criterion) => criterion.met).length;
}

/** Met by a check, or approved as a judged criterion by the user. */
export function criterionDone(criterion: LoopCriterion): boolean {
	return criterion.met || (criterion.kind === "judged" && criterion.approved === true);
}

/** Met by a check, or approved as a judged criterion by the user. */
export function doneCount(loop: LoopState): number {
	return loop.criteria.filter(criterionDone).length;
}

/** User-editable part of a criterion. Results and evidence are not editable. */
export interface CriterionEdit {
	id?: string;
	text: string;
	kind: CriterionKind;
	check?: string;
}

/** `--check` flags become check criteria; supplying one freezes the contract. */
export function criteriaFromChecks(checks: string[]): LoopCriterion[] {
	if (checks.length > MAX_CRITERIA) {
		throw new Error(`too many --check flags: ${checks.length} (limit ${MAX_CRITERIA})`);
	}
	return checks.map((command) => {
		const check = command.trim();
		if (!check) throw new Error("--check must not be empty");
		return { id: randomUUID(), text: check, kind: "check" as const, check, met: false };
	});
}

/**
 * Validate user-edited criteria and carry evidence forward for unchanged
 * definitions. A changed definition (text, kind, or command) is a new check:
 * its result, evidence, and approval are dropped.
 */
export function buildCriteriaFromEdits(existing: LoopCriterion[], edits: CriterionEdit[]): LoopCriterion[] {
	if (edits.length === 0) throw new Error("a loop needs at least one criterion");
	if (edits.length > MAX_CRITERIA) {
		throw new Error(`too many criteria: ${edits.length} (limit ${MAX_CRITERIA})`);
	}
	const seen = new Set<string>();
	return edits.map((edit) => {
		const text = typeof edit.text === "string" ? edit.text.trim() : "";
		if (!text) throw new Error("criterion text must not be empty");
		if (edit.kind !== "check" && edit.kind !== "judged") {
			throw new Error(`criterion ${JSON.stringify(text)} has unknown kind ${JSON.stringify(edit.kind)}; use "check" or "judged"`);
		}
		const check = edit.kind === "check" ? (typeof edit.check === "string" ? edit.check.trim() : "") : undefined;
		if (edit.kind === "check" && !check) {
			throw new Error(`check criterion ${JSON.stringify(text)} has no command`);
		}
		if (edit.kind === "judged" && edit.check) {
			throw new Error(`judged criterion ${JSON.stringify(text)} must not carry a check command`);
		}
		const old = edit.id ? existing.find((criterion) => criterion.id === edit.id) : undefined;
		const id = old?.id ?? randomUUID();
		if (seen.has(id)) throw new Error(`duplicate criterion id ${JSON.stringify(id)}`);
		seen.add(id);
		if (old && old.kind === edit.kind && old.text === text && old.check === check) return old;
		return { id, text, kind: edit.kind, check, met: false };
	});
}

export function statusLabel(status: LoopStatus): string {
	switch (status) {
		case "draft":
			return "draft";
		case "active":
			return "active";
		case "paused":
			return "paused";
		case "stopped":
			return "stopped";
		case "ready_for_review":
			return "ready for review";
		case "approved":
			return "approved";
	}
}

export function stopReasonLabel(reason: LoopStopReason): string {
	switch (reason) {
		case "turn_cap":
			return "turn cap reached";
		case "no_progress":
			return "no progress";
		case "repeated_failure":
			return "same check failed repeatedly";
		case "aborted":
			return "aborted";
		case "error":
			return "error";
		case "follow_up":
			return "user follow-up";
	}
}

/** Human hint that matches the commands P1 actually implements. */
export function statusHint(loop: LoopState): string {
	switch (loop.status) {
		case "draft":
			return "waiting for the criteria to be approved";
		case "active":
			return "continuing until the criteria are met";
		case "paused":
			return "stopped, unreviewed; /loop resume to continue";
		case "stopped":
			return `${loop.stopReason ? stopReasonLabel(loop.stopReason) : "stopped"}; /loop resume to continue`;
		case "ready_for_review":
			return "checks pass; waiting for human review";
		case "approved":
			return "accepted by the user";
	}
}

export function commandsFor(loop: LoopState): string {
	switch (loop.status) {
		case "draft":
			return "Commands: /loop edit, /loop clear";
		case "approved":
			return "Commands: /loop clear";
		case "ready_for_review":
			return "Commands: /loop approve, /loop resume, /loop edit, /loop clear";
		case "paused":
		case "stopped":
			return "Commands: /loop resume, /loop edit, /loop clear";
		case "active":
			return "Commands: /loop pause, /loop edit, /loop clear";
	}
}
