/**
 * Filesystem side of loop persistence.
 *
 * The session log is canonical. Everything here is a mirror for inspection:
 *
 *   <config-dir>/loop/
 *   ├── index.json                     # [{ id, shortId, name, status, timestamps }]
 *   └── <shortId>/
 *       ├── loop.json                  # full state snapshot
 *       └── checks/<criterionId>.log   # full output of the latest check run
 *
 * The config directory name comes from Pi (`CONFIG_DIR_NAME`), so a rebranded
 * distribution writes `.my-agent/loop/` instead of `.pi/loop/`. Both `loop/`
 * and `plans/` are added to the repository's local `info/exclude` so runtime
 * state never shows up in `git status`.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";

import { isLoopStatus, type LoopState, type LoopStatus } from "./state.ts";

const LOOP_DIR = "loop";
const MIRROR_FILE = "loop.json";
const INDEX_FILE = "index.json";
const CHECKS_DIR = "checks";
const EXCLUDED_DIRS = ["loop", "plans"];
const SHORT_ID_PATTERN = /^[a-z0-9-]{1,64}$/;
const SAFE_LOG_NAME = /^[A-Za-z0-9._-]{1,64}$/;

export interface LoopIndexEntry {
	id: string;
	shortId: string;
	name: string;
	status: LoopStatus;
	createdAt: number;
	updatedAt: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function epoch(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

export function loopRootDir(cwd: string): string {
	return join(cwd, CONFIG_DIR_NAME, LOOP_DIR);
}

export function loopMirrorDir(cwd: string, shortId: string): string {
	if (!SHORT_ID_PATTERN.test(shortId)) throw new Error(`unsafe loop short id: ${JSON.stringify(shortId)}`);
	return join(loopRootDir(cwd), shortId);
}

export function loopMirrorPath(cwd: string, shortId: string): string {
	return join(loopMirrorDir(cwd, shortId), MIRROR_FILE);
}

export function loopChecksDir(cwd: string, shortId: string): string {
	return join(loopMirrorDir(cwd, shortId), CHECKS_DIR);
}

/**
 * Log path for one criterion. Criterion ids are usually UUIDs, but edits may
 * carry anything, so an unsafe id is replaced with a sanitized stem plus a
 * digest suffix that keeps two odd ids from colliding.
 */
export function loopCheckLogPath(cwd: string, shortId: string, criterionId: string): string {
	const safe = SAFE_LOG_NAME.test(criterionId) && !criterionId.startsWith(".");
	const name = safe
		? criterionId
		: `${criterionId.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^\.+|-+$/g, "").slice(0, 48) || "criterion"}-${createHash("sha256").update(criterionId).digest("hex").slice(0, 8)}`;
	return join(loopChecksDir(cwd, shortId), `${name}.log`);
}

/** Overwrite a criterion's log; returns its path. */
export function writeLoopCheckLog(cwd: string, shortId: string, criterionId: string, content: string): string {
	const path = loopCheckLogPath(cwd, shortId, criterionId);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content, "utf8");
	return path;
}

export function loopIndexPath(cwd: string): string {
	return join(loopRootDir(cwd), INDEX_FILE);
}

function normalizeIndexEntry(value: unknown): LoopIndexEntry | null {
	const raw = asRecord(value);
	if (!raw) return null;
	const id = typeof raw.id === "string" ? raw.id.trim() : "";
	if (!id) return null;
	const shortId = typeof raw.shortId === "string" && SHORT_ID_PATTERN.test(raw.shortId) ? raw.shortId : id.slice(0, 8);
	if (!SHORT_ID_PATTERN.test(shortId)) return null;
	const createdAt = epoch(raw.createdAt, Date.now());
	return {
		id,
		shortId,
		name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : "loop",
		status: isLoopStatus(raw.status) ? raw.status : "draft",
		createdAt,
		updatedAt: epoch(raw.updatedAt, createdAt),
	};
}

/** Never throws: a missing or corrupt index reads as empty. */
export function readLoopIndex(cwd: string): LoopIndexEntry[] {
	try {
		const parsed: unknown = JSON.parse(readFileSync(loopIndexPath(cwd), "utf8"));
		if (!Array.isArray(parsed)) return [];
		return parsed.map(normalizeIndexEntry).filter((entry): entry is LoopIndexEntry => entry !== null);
	} catch {
		return [];
	}
}

function writeLoopIndex(cwd: string, entries: LoopIndexEntry[]): void {
	const path = loopIndexPath(cwd);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(entries, null, 2)}\n`, "utf8");
}

function indexEntryFor(loop: LoopState): LoopIndexEntry {
	return {
		id: loop.id,
		shortId: loop.shortId,
		name: loop.name,
		status: loop.status,
		createdAt: loop.createdAt,
		updatedAt: loop.updatedAt,
	};
}

/** Insert or refresh the entry for `loop`, newest first. */
export function upsertLoopIndex(cwd: string, loop: LoopState): void {
	const entries = readLoopIndex(cwd).filter((entry) => entry.id !== loop.id);
	entries.push(indexEntryFor(loop));
	entries.sort((a, b) => b.updatedAt - a.updatedAt);
	writeLoopIndex(cwd, entries);
}

export function removeLoopIndexEntry(cwd: string, id: string): void {
	const entries = readLoopIndex(cwd);
	const remaining = entries.filter((entry) => entry.id !== id);
	if (remaining.length !== entries.length) writeLoopIndex(cwd, remaining);
}

/**
 * Write the full snapshot and refresh the index. `checks/` is created eagerly
 * so the check runner only has to open files.
 */
export function writeLoopMirror(cwd: string, loop: LoopState): void {
	mkdirSync(loopChecksDir(cwd, loop.shortId), { recursive: true });
	writeFileSync(loopMirrorPath(cwd, loop.shortId), `${JSON.stringify(loop, null, 2)}\n`, "utf8");
	upsertLoopIndex(cwd, loop);
}

/** Remove the loop's mirror directory and its index entry. */
export function deleteLoopMirror(cwd: string, loop: LoopState): void {
	rmSync(loopMirrorDir(cwd, loop.shortId), { recursive: true, force: true });
	removeLoopIndexEntry(cwd, loop.id);
}

/** Most recent entries, newest first. */
export function recentLoops(cwd: string, limit: number): LoopIndexEntry[] {
	return readLoopIndex(cwd)
		.sort((a, b) => b.updatedAt - a.updatedAt)
		.slice(0, Math.max(0, limit));
}

/**
 * Append `.pi/loop/` and `.pi/plans/` to `<git-common-dir>/info/exclude`.
 * Local only, never committed.
 *
 * The patterns are prefixed with the working directory's path inside the
 * repository (`git rev-parse --show-prefix`): a pattern containing a separator
 * is anchored to the exclude file's directory, which is the repository root, so
 * a bare `.pi/loop/` would not cover a session started in a subdirectory.
 *
 * A jj workspace with no `.git` has no exclude file to write — jj's own store
 * keeps its git data without one — so there runtime state can appear in
 * `jj status`. Documented rather than worked around.
 */
export function ensureLoopExcludes(cwd: string): void {
	const gitDir = gitCommonDir(cwd);
	if (!gitDir) return;
	const excludePath = resolve(cwd, gitDir, "info", "exclude");
	let existing = "";
	try {
		existing = readFileSync(excludePath, "utf8");
	} catch {
		// Missing exclude file: created below.
	}
	const lines = new Set(
		existing
			.split(/\r?\n/)
			.map((line) => line.trim().replace(/\/+$/, ""))
			.filter(Boolean),
	);
	const prefix = gitPrefix(cwd);
	const missing = EXCLUDED_DIRS.map((dir) => `${prefix}${CONFIG_DIR_NAME}/${dir}/`).filter(
		(line) => !lines.has(line.replace(/\/+$/, "")),
	);
	if (missing.length === 0) return;
	mkdirSync(dirname(excludePath), { recursive: true });
	const lead = existing && !existing.endsWith("\n") ? "\n" : "";
	appendFileSync(excludePath, `${lead}${missing.join("\n")}\n`, "utf8");
}

/** The cwd's path inside the repository, with a trailing slash (empty at the root). */
function gitPrefix(cwd: string): string {
	try {
		return execFileSync("git", ["rev-parse", "--show-prefix"], {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
	} catch {
		return "";
	}
}

function gitCommonDir(cwd: string): string | null {
	for (const args of [["rev-parse", "--git-common-dir"], ["rev-parse", "--git-dir"]]) {
		try {
			const result = execFileSync("git", args, {
				cwd,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
			}).trim();
			if (result) return result;
		} catch {
			// Not a git repo (or git unavailable): try the next form, then give up.
		}
	}
	return null;
}
