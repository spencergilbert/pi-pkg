/**
 * Criterion checks for loops.
 *
 * A `check` criterion is a shell command run by the harness, never by the
 * model. Checks run at the settle boundary (after a run finishes, before Pi
 * goes idle), so a loop's evidence always describes the tree the user is about
 * to see.
 *
 *   bash -lc <command>        cwd: the session cwd, stdout+stderr interleaved
 *   <shortId>/checks/<id>.log full output of the latest run per criterion
 *
 * Each run records its exit code, duration, output digest, and a tail. The tail
 * is what the next continuation prompt carries, so a failing check is visible
 * without replaying the log. Consecutive failures with the same digest feed the
 * identical-failure brake; a pass resets it.
 *
 * When the cwd is a git repository the working tree gets a content fingerprint
 * (HEAD, status, tracked diff, untracked contents) and a criterion whose last
 * result was gathered at the same fingerprint is reused instead of rerun. A
 * non-git directory has no fingerprint: every run reruns its checks and the
 * no-progress brake falls back to tool activity.
 */

import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";

import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";

import {
	criterionDone,
	type LoopCheckResult,
	type LoopCriterion,
	type LoopState,
	type LoopStatus,
	type LoopStopReason,
} from "./state.ts";
import { writeLoopCheckLog } from "./storage.ts";

/** Generous enough for a test suite, short enough to notice a hung command. */
export const DEFAULT_CHECK_TIMEOUT_MS = 5 * 60_000;
/** Conventional shell exit code for an exceeded time limit. */
export const CHECK_TIMEOUT_EXIT_CODE = 124;
/** Conventional shell exit code for an interrupted command. */
export const CHECK_ABORTED_EXIT_CODE = 130;
export const CHECK_TAIL_LINES = 40;
export const CHECK_TAIL_MAX_CHARS = 4_000;

const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_FINGERPRINT_FILES = 500;
const MAX_FINGERPRINT_FILE_BYTES = 1024 * 1024;
const MAX_GIT_OUTPUT_BYTES = 32 * 1024 * 1024;
const GIT_TIMEOUT_MS = 30_000;
const ANSI_PATTERN = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007]*\u0007|[@-_])/g;
/** Runtime state never counts as a working-tree change. */
/**
 * Matched anywhere in the path, not just at the start: a session started in a
 * subdirectory mirrors to `sub/.pi/loop/`, which a prefix test would miss and
 * then report as a working-tree change on every settle.
 */
const RUNTIME_MARKER = `/${CONFIG_DIR_NAME}/loop/`;

function isRuntimePath(path: string): boolean {
	return `/${path}`.includes(RUNTIME_MARKER);
}

/** One execution of a check command. */
export interface CheckResult {
	/** 0 means the criterion holds; 124/130 mean the runner killed it. */
	exitCode: number;
	timedOut: boolean;
	aborted: boolean;
	durationMs: number;
	/** Combined stdout and stderr, truncated at `MAX_OUTPUT_BYTES`. */
	output: string;
	digest: string;
	tail: string;
	truncated: boolean;
}

export interface CheckOptions {
	cwd: string;
	/** Milliseconds before the command is killed. 0 disables the limit. */
	timeoutMs?: number;
	signal?: AbortSignal;
	env?: NodeJS.ProcessEnv;
}

/** Transient run details for the footer; never part of loop state. */
export interface LoopCheckProgress {
	/** Check criteria finished so far (run or cached). */
	completed: number;
	/** Check criteria with a command in the contract. */
	total: number;
	/** Criterion whose command is running, when there is one. */
	current?: LoopCriterion;
	/** When the current command or fingerprint phase started. */
	startedAt: number;
}

export interface RunLoopChecksOptions {
	cwd: string;
	timeoutMs?: number;
	signal?: AbortSignal;
	/** Set false to skip writing `<shortId>/checks/*.log` (tests). */
	logs?: boolean;
	now?: () => number;
	/** Called around fingerprinting and each command for live UI progress. */
	onProgress?: (progress: LoopCheckProgress) => void;
}

export interface LoopCheckReport {
	criteria: LoopCriterion[];
	/** Ids of criteria whose commands ran. */
	ran: string[];
	/** Ids of criteria reused because the tree fingerprint was unchanged. */
	skipped: string[];
	/** Null outside a git repository, where results are never cached. */
	fingerprint: string | null;
	/** Set when a criterion hit the identical-failure brake. */
	repeatedFailure?: LoopCriterion;
	/** Set when every criterion is met or approved. */
	allDone: boolean;
}

export interface CheckTransition {
	status: LoopStatus;
	stopReason?: LoopStopReason;
	stopDetail?: string;
}

/** Strip ANSI escapes so a colored and an uncolored run digest alike. */
export function stripAnsi(text: string): string {
	return text.replace(ANSI_PATTERN, "");
}

/** Newline and trailing-whitespace normalization shared by digest and tail. */
function normalizeOutput(output: string): string {
	return stripAnsi(output)
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map((line) => line.replace(/\s+$/u, ""))
		.join("\n")
		.replace(/\n+$/u, "");
}

/** Digest of the normalized output; equal digests mean an identical failure. */
export function checkDigest(output: string): string {
	return createHash("sha256").update(normalizeOutput(output)).digest("hex");
}

/** Last lines of the normalized output, capped by lines and characters. */
export function checkTail(output: string, maxLines = CHECK_TAIL_LINES, maxChars = CHECK_TAIL_MAX_CHARS): string {
	const normalized = normalizeOutput(output);
	if (!normalized) return "";
	const lines = normalized.split("\n");
	const tail = lines.slice(-Math.max(1, maxLines)).join("\n");
	return tail.length > maxChars ? tail.slice(-maxChars) : tail;
}

/**
 * Run one `bash -lc` check with a hard timeout. Never rejects: spawn failures
 * and signals become a non-zero exit code, because a broken check is a failed
 * criterion, not an extension crash.
 */
export function runCheck(command: string, options: CheckOptions): Promise<CheckResult> {
	return new Promise((resolve) => {
		const started = Date.now();
		const timeoutMs = options.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;
		const chunks: Buffer[] = [];
		let bytes = 0;
		let truncated = false;
		let timedOut = false;
		let aborted = options.signal?.aborted === true;
		let settled = false;

		let child: ReturnType<typeof spawn> | undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let onAbort: () => void = () => {};

		const finish = (code: number | null) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			options.signal?.removeEventListener("abort", onAbort);
			const output = Buffer.concat(chunks).toString("utf8");
			resolve({
				exitCode: code ?? (timedOut ? CHECK_TIMEOUT_EXIT_CODE : aborted ? CHECK_ABORTED_EXIT_CODE : 1),
				timedOut,
				aborted,
				durationMs: Date.now() - started,
				output,
				digest: checkDigest(output),
				tail: checkTail(output),
				truncated,
			});
		};

		const kill = () => {
			if (!child?.pid) return;
			try {
				// `detached` gives the shell its own process group, so the whole
				// pipeline dies instead of only the outermost bash.
				if (process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
				else child.kill("SIGKILL");
			} catch {
				try {
					child.kill("SIGKILL");
				} catch {
					// Already gone.
				}
			}
		};

		try {
			if (options.signal?.aborted) {
				aborted = true;
				finish(CHECK_ABORTED_EXIT_CODE);
				return;
			}
			child = spawn("bash", ["-lc", command], {
				cwd: options.cwd,
				env: options.env ?? process.env,
				stdio: ["ignore", "pipe", "pipe"],
				detached: process.platform !== "win32",
			});
		} catch {
			finish(1);
			return;
		}

		const collect = (chunk: Buffer) => {
			const room = MAX_OUTPUT_BYTES - bytes;
			if (room <= 0) {
				truncated = true;
				return;
			}
			const kept = chunk.byteLength > room ? chunk.subarray(0, room) : chunk;
			chunks.push(kept);
			bytes += kept.byteLength;
			if (kept.byteLength < chunk.byteLength) truncated = true;
		};
		child.stdout?.on("data", collect);
		child.stderr?.on("data", collect);

		timer = timeoutMs > 0
			? setTimeout(() => {
					timedOut = true;
					kill();
				}, timeoutMs)
			: undefined;
		timer?.unref?.();

		onAbort = () => {
			aborted = true;
			kill();
		};
		options.signal?.addEventListener("abort", onAbort, { once: true });
		if (options.signal?.aborted) onAbort();

		child.on("error", () => finish(null));
		child.on("close", (code) => finish(code));
	});
}

function gitOutput(cwd: string, args: string[]): Promise<string | null> {
	return new Promise((resolve) => {
		execFile(
			"git",
			args,
			{ cwd, encoding: "utf8", maxBuffer: MAX_GIT_OUTPUT_BYTES, timeout: GIT_TIMEOUT_MS },
			(error, stdout) => resolve(error ? null : stdout),
		);
	});
}

/** Untracked paths from `git status --porcelain=v1 -z`, renames skipped. */
function untrackedPaths(status: string): string[] {
	const fields = status.split("\0");
	const paths: string[] = [];
	for (let i = 0; i < fields.length; i++) {
		const field = fields[i];
		if (field.length < 4) continue;
		const code = field.slice(0, 2);
		const path = field.slice(3);
		if (code.startsWith("R") || code.startsWith("C")) {
			i += 1; // The next NUL-separated field is the original path.
			continue;
		}
		if (code === "??") paths.push(path);
	}
	return paths.sort();
}

/**
 * Drop status entries under the loop's own storage. `info/exclude` already
 * hides them in a writable checkout, but the fingerprint must not depend on
 * that succeeding.
 */
function omitRuntimePaths(status: string): string {
	const fields = status.split("\0");
	const kept: string[] = [];
	for (let i = 0; i < fields.length; i++) {
		const field = fields[i];
		if (field.length < 4) {
			kept.push(field);
			continue;
		}
		const code = field.slice(0, 2);
		const path = field.slice(3);
		const renamed = code.startsWith("R") || code.startsWith("C");
		const original = renamed ? fields[i + 1] : undefined;
		if (renamed) i += 1;
		if (isRuntimePath(path) || (original !== undefined && isRuntimePath(original))) continue;
		kept.push(field);
		if (original !== undefined) kept.push(original);
	}
	return kept.join("\0");
}

/**
 * Tracked changes against HEAD. Before the first commit there is no HEAD, so
 * the index listing and the worktree-vs-index diff stand in for it.
 */
async function trackedChanges(root: string, head: string): Promise<string | null> {
	// `null` means "unknown", not "unchanged": a failed diff must not fingerprint
	// as an empty one, or a changed tree inherits the previous settle's results.
	if (head) return gitOutput(root, ["diff", "HEAD", "--binary", "--no-ext-diff", "--"]);
	const index = await gitOutput(root, ["ls-files", "-s", "--"]);
	const worktree = await gitOutput(root, ["diff", "--binary", "--no-ext-diff", "--"]);
	if (index === null || worktree === null) return null;
	return `index:${index}\0worktree:${worktree}`;
}

/**
 * Content fingerprint of the working tree, or null outside a git repository.
 *
 * Tracked changes come from `git diff HEAD --binary`; untracked files are
 * invisible to that, so their contents are hashed separately (bounded by file
 * size and count). A clean tree still fingerprints HEAD, which changes on
 * commit.
 */
export async function fingerprintTree(cwd: string): Promise<string | null> {
	const root = (await gitOutput(cwd, ["rev-parse", "--show-toplevel"]))?.trim();
	if (!root) return null;
	const head = (await gitOutput(root, ["rev-parse", "--verify", "--quiet", "HEAD"]))?.trim() ?? "";
	const statusOutput = await gitOutput(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
	// `null` means the probe failed, not a clean tree: an empty status would drop
	// the untracked paths from the fingerprint, and a changed tree would then
	// reuse the previous settle's results.
	if (statusOutput === null) return null;
	const status = omitRuntimePaths(statusOutput);
	const tracked = await trackedChanges(root, head);
	if (tracked === null) return null;

	const hash = createHash("sha256");
	hash.update(`head:${head}\0status:${status}\0tracked:${createHash("sha256").update(tracked).digest("hex")}\0`);
	for (const rel of untrackedPaths(status).slice(0, MAX_FINGERPRINT_FILES)) {
		hash.update(`file:${rel}:`);
		try {
			const info = await stat(join(root, rel));
			if (!info.isFile()) {
				hash.update("not-a-file");
			} else if (info.size <= MAX_FINGERPRINT_FILE_BYTES) {
				hash.update(createHash("sha256").update(await readFile(join(root, rel))).digest("hex"));
			} else {
				// Hashing a huge untracked file every settle is a bad trade;
				// size+mtime still moves when it is rewritten.
				hash.update(`large:${info.size}:${Math.floor(info.mtimeMs)}`);
			}
		} catch {
			hash.update("unreadable");
		}
		hash.update("\0");
	}
	return hash.digest("hex");
}

/** Merge a run into the criterion: pass flips `met`, failure keeps the streak. */
export function applyCheckResult(
	criterion: LoopCriterion,
	result: Pick<CheckResult, "exitCode" | "timedOut" | "durationMs" | "digest" | "tail">,
	fingerprint: string | null,
	now = Date.now(),
): LoopCriterion {
	const passed = result.exitCode === 0;
	const previous = criterion.lastCheck;
	const sameFailure =
		!passed &&
		previous !== undefined &&
		previous.exitCode !== 0 &&
		previous.digest !== undefined &&
		previous.digest === result.digest;
	const identicalFailures = passed ? 0 : sameFailure ? (previous?.identicalFailures ?? 1) + 1 : 1;
	const outcome = passed
		? `exit 0 · ${formatDuration(result.durationMs)}`
		: result.timedOut
			? `timed out · ${formatDuration(result.durationMs)}`
			: `exit ${result.exitCode} · ${formatDuration(result.durationMs)}`;
	const lastCheck: LoopCheckResult = {
		at: now,
		exitCode: result.exitCode,
		durationMs: result.durationMs,
		digest: result.digest,
		tail: result.tail,
		fingerprint: fingerprint ?? undefined,
		identicalFailures,
		timedOut: result.timedOut ? true : undefined,
	};
	return { ...criterion, met: passed, evidence: outcome, lastCheck };
}

export function formatDuration(ms: number): string {
	return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

/** First criterion that has failed identically `limit` times in a row. */
export function repeatedFailureCriterion(criteria: LoopCriterion[], limit: number): LoopCriterion | undefined {
	return criteria.find(
		(criterion) =>
			criterion.kind === "check" &&
			criterion.lastCheck !== undefined &&
			criterion.lastCheck.exitCode !== 0 &&
			(criterion.lastCheck.identicalFailures ?? 0) >= Math.max(1, limit),
	);
}

/**
 * Status implied by the check results, or null to stay active. All-done flips
 * to review; otherwise a criterion that failed identically `failureLimit` times
 * stops the loop.
 */
export function checkTransition(criteria: LoopCriterion[], failureLimit: number): CheckTransition | null {
	if (criteria.length > 0 && criteria.every(criterionDone)) {
		return { status: "ready_for_review" };
	}
	const failed = repeatedFailureCriterion(criteria, failureLimit);
	if (failed) {
		const count = failed.lastCheck?.identicalFailures ?? failureLimit;
		return {
			status: "stopped",
			stopReason: "repeated_failure",
			stopDetail: `${failed.check ?? failed.text} failed identically ${count} times`,
		};
	}
	return null;
}

/** Log body for one run: enough to reproduce, then the full output. */
export function formatCheckLog(criterion: LoopCriterion, result: CheckResult, fingerprint: string | null): string {
	const header = [
		`# ${criterion.text}`,
		`command: ${criterion.check ?? ""}`,
		`exit: ${result.exitCode}${result.timedOut ? " (timed out)" : ""}${result.aborted ? " (aborted)" : ""}`,
		`duration: ${formatDuration(result.durationMs)}`,
		`fingerprint: ${fingerprint ?? "none"}`,
		`at: ${new Date().toISOString()}`,
		`truncated: ${result.truncated}`,
	];
	return `${header.join("\n")}\n\n${result.output}${result.output.endsWith("\n") ? "" : "\n"}`;
}

/**
 * Run the check criteria for `loop`, reusing results when the tree is
 * unchanged, writing per-criterion logs, and updating each criterion's tail,
 * digest, and identical-failure streak.
 */
export async function runLoopChecks(loop: LoopState, options: RunLoopChecksOptions): Promise<LoopCheckReport> {
	const now = options.now ?? Date.now;
	const total = loop.criteria.filter((criterion) => criterion.kind === "check" && criterion.check).length;
	let completed = 0;
	options.onProgress?.({ completed, total, startedAt: now() });
	const fingerprint = await fingerprintTree(options.cwd);
	const criteria: LoopCriterion[] = [];
	const ran: string[] = [];
	const skipped: string[] = [];

	for (let i = 0; i < loop.criteria.length; i++) {
		const criterion = loop.criteria[i];
		if (criterion.kind !== "check" || !criterion.check) {
			criteria.push(criterion);
			continue;
		}
		if (fingerprint !== null && criterion.lastCheck?.fingerprint === fingerprint) {
			criteria.push(criterion);
			skipped.push(criterion.id);
			completed += 1;
			options.onProgress?.({ completed, total, startedAt: now() });
			continue;
		}
		options.onProgress?.({ completed, total, current: criterion, startedAt: now() });
		const result = await runCheck(criterion.check, {
			cwd: options.cwd,
			timeoutMs: options.timeoutMs,
			signal: options.signal,
		});
		if (options.logs !== false) {
			try {
				writeLoopCheckLog(options.cwd, loop.shortId, criterion.id, formatCheckLog(criterion, result, fingerprint));
			} catch {
				// The session entry stays canonical; a read-only mirror is not fatal.
			}
		}
		criteria.push(applyCheckResult(criterion, result, fingerprint, now()));
		ran.push(criterion.id);
		completed += 1;
		options.onProgress?.({ completed, total, startedAt: now() });
		if (result.aborted) {
			// Keep the untouched remainder in the state instead of dropping it.
			criteria.push(...loop.criteria.slice(i + 1));
			break;
		}
	}

	return {
		criteria,
		ran,
		skipped,
		fingerprint,
		repeatedFailure: repeatedFailureCriterion(criteria, loop.brakes.identicalFailures),
		allDone: criteria.length > 0 && criteria.every(criterionDone),
	};
}
