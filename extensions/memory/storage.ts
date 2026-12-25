/**
 * File-backed project memory storage.
 *
 * Notes live outside the repository under:
 *
 *   <agent-dir>/memory/projects/<sanitized-basename>-<hash8>/<name>.md
 *
 * The key is the realpath of the nearest ancestor containing `.git` (or the
 * realpath of the working directory outside git). Each note is a Markdown file
 * with the small frontmatter block from `frontmatter.ts`.
 *
 * Writes are atomic (temp file + rename) and compare body sizes before
 * replacing an existing non-empty note. Every mutating operation takes an
 * explicit `force` or is an append/delete so a terse model overwrite cannot
 * silently shrink memory.
 */

import { createHash, randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";

import {
	defaultTitle,
	encodeNote,
	normalizeTags,
	normalizeTitle,
	parseNote,
	type Note,
} from "./frontmatter.ts";

export const MAX_BODY_BYTES = 20 * 1024;
const NOTE_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SEARCH_LIMIT = 50;
const SNIPPET_CHARS = 160;

export type MemoryErrorCode =
	| "invalid_name"
	| "invalid_tags"
	| "invalid_title"
	| "invalid_input"
	| "invalid_frontmatter"
	| "too_large"
	| "replace_requires_force"
	| "not_found"
	| "read_failed"
	| "write_failed";

export class MemoryError extends Error {
	readonly code: MemoryErrorCode;
	readonly details?: Record<string, unknown>;

	constructor(code: MemoryErrorCode, message: string, details?: Record<string, unknown>) {
		super(message);
		this.name = "MemoryError";
		this.code = code;
		this.details = details;
	}
}

export interface NoteSummary {
	name: string;
	title: string;
	tags: string[];
	updated: string;
	bytes: number;
}

export interface SearchMatch extends NoteSummary {
	snippet: string;
}

export interface SearchResult {
	matches: SearchMatch[];
	truncated: boolean;
}

export interface WriteInput {
	name: string;
	body: string;
	title?: string;
	tags?: string[];
	force?: boolean;
}

export interface AppendInput {
	name: string;
	body: string;
	title?: string;
	tags?: string[];
}

export interface WriteResult {
	action: "created" | "updated";
	name: string;
	title: string;
	tags: string[];
	updated: string;
	bytes: number;
	previousBytes?: number;
	delta?: number;
}

function realpathOrResolve(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
}

/** Nearest ancestor containing `.git` (directory or worktree file), else cwd. */
export function findProjectRoot(cwd: string): string {
	const start = realpathOrResolve(cwd);
	let current = start;
	while (true) {
		if (existsSync(join(current, ".git"))) return current;
		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
	}
	return start;
}

export function projectId(root: string): string {
	const canonical = realpathOrResolve(root);
	const hash = createHash("sha256").update(canonical).digest("hex").slice(0, 8);
	const base = basename(canonical)
		.replace(/[^A-Za-z0-9._-]+/g, "-")
		.replace(/^[._-]+|[._-]+$/g, "")
		.slice(0, 40)
		.toLowerCase();
	return `${base || "project"}-${hash}`;
}

export function projectMemoryDir(agentDir: string, cwd: string): string {
	const root = findProjectRoot(cwd);
	return join(agentDir, "memory", "projects", projectId(root));
}

export function validateNoteName(raw: string): string {
	let name = raw.trim();
	if (name.toLowerCase().endsWith(".md")) name = name.slice(0, -3);
	if (!NOTE_NAME_PATTERN.test(name)) {
		throw new MemoryError(
			"invalid_name",
			`Invalid memory name ${JSON.stringify(raw)}. Use a lowercase slug like "build-gotchas" (letters, digits, ".", "_", "-"; max 64 chars).`,
		);
	}
	return name;
}

export function notePath(dir: string, raw: string): string {
	const name = validateNoteName(raw);
	const base = resolve(dir);
	const path = resolve(base, `${name}.md`);
	if (path !== join(base, `${name}.md`) || !path.startsWith(`${base}${sep}`)) {
		throw new MemoryError("invalid_name", `Invalid memory name ${JSON.stringify(raw)}.`);
	}
	return path;
}

function bodyBytes(body: string): number {
	return Buffer.byteLength(body, "utf8");
}

function assertBodySize(body: string, name: string): number {
	const bytes = bodyBytes(body);
	if (bytes > MAX_BODY_BYTES) {
		throw new MemoryError(
			"too_large",
			`Memory "${name}" body is ${bytes} bytes; the limit is ${MAX_BODY_BYTES} bytes. Condense it or split it into notes.`,
			{ bytes, maxBytes: MAX_BODY_BYTES },
		);
	}
	return bytes;
}

async function readRawIfExists(path: string): Promise<string | null> {
	try {
		return await readFile(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw new MemoryError("read_failed", `Cannot read memory: ${(error as Error).message}`);
	}
}

async function writeAtomic(path: string, text: string): Promise<void> {
	const dir = dirname(path);
	await mkdir(dir, { recursive: true });
	const temp = join(dir, `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
	try {
		await writeFile(temp, text, { encoding: "utf8", flag: "wx" });
		await rename(temp, path);
	} catch (error) {
		await rm(temp, { force: true }).catch(() => undefined);
		throw new MemoryError("write_failed", `Cannot write memory: ${(error as Error).message}`);
	}
}

function summaryOf(note: Note): NoteSummary {
	return {
		name: note.name,
		title: note.title,
		tags: note.tags,
		updated: note.updated,
		bytes: bodyBytes(note.body),
	};
}

export async function loadNote(dir: string, raw: string): Promise<Note> {
	const name = validateNoteName(raw);
	const path = notePath(dir, name);
	const text = await readRawIfExists(path);
	if (text === null) throw new MemoryError("not_found", `Memory not found: ${name}`, { name });
	const parsed = parseNote(text, name);
	if (!parsed.ok) {
		throw new MemoryError("invalid_frontmatter", `Memory "${name}" has invalid frontmatter: ${parsed.error}`, { name });
	}
	return parsed.note;
}

export async function readRawNote(dir: string, raw: string): Promise<string> {
	const name = validateNoteName(raw);
	const path = notePath(dir, name);
	const text = await readRawIfExists(path);
	if (text === null) throw new MemoryError("not_found", `Memory not found: ${name}`, { name });
	return text;
}

export async function listNotes(dir: string): Promise<{ notes: NoteSummary[]; warnings: string[] }> {
	let entries: string[];
	try {
		entries = await readdir(dir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { notes: [], warnings: [] };
		throw new MemoryError("read_failed", `Cannot list memories: ${(error as Error).message}`);
	}
	const notes: NoteSummary[] = [];
	const warnings: string[] = [];
	for (const file of entries.filter((entry) => entry.endsWith(".md") && !entry.startsWith(".")).sort()) {
		const stem = file.slice(0, -3);
		if (!NOTE_NAME_PATTERN.test(stem)) {
			warnings.push(`skipped ${file}: invalid memory name`);
			continue;
		}
		try {
			const note = await loadNote(dir, stem);
			notes.push(summaryOf(note));
		} catch (error) {
			warnings.push(`skipped ${file}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return { notes, warnings };
}

function snippetFor(note: Note, query: string): string {
	const body = note.body;
	const bodyLower = body.toLowerCase();
	const queryLower = query.toLowerCase();
	let index = queryLower ? bodyLower.indexOf(queryLower) : -1;
	if (index >= 0) {
		const start = Math.max(0, index - 60);
		const end = Math.min(body.length, index + queryLower.length + 100);
		const text = body.slice(start, end).replace(/\s+/g, " ").trim();
		return `${start > 0 ? "…" : ""}${text}${end < body.length ? "…" : ""}`.slice(0, SNIPPET_CHARS);
	}
	const preview = body.replace(/\s+/g, " ").trim().slice(0, SNIPPET_CHARS);
	if (preview) return preview;
	return `title: ${note.title}; tags: ${note.tags.join(", ") || "(none)"}`;
}

export async function searchNotes(dir: string, query: string, tag?: string): Promise<SearchResult> {
	const queryTrim = query.trim();
	const tagTrim = tag?.trim() ?? "";
	if (!queryTrim && !tagTrim) {
		throw new MemoryError("invalid_input", "search needs a query or a tag.");
	}
	const queryLower = queryTrim.toLowerCase();
	const tagLower = tagTrim.toLowerCase();
	const { notes } = await listNotes(dir);
	const matches: SearchMatch[] = [];
	let truncated = false;
	for (const noteSummary of notes) {
		if (tagLower && !noteSummary.tags.some((item) => item.toLowerCase() === tagLower)) continue;
		let note: Note;
		try {
			note = await loadNote(dir, noteSummary.name);
		} catch {
			continue;
		}
		if (queryLower) {
			const haystack = `${note.name}\n${note.title}\n${note.tags.join(" ")}\n${note.body}`.toLowerCase();
			if (!haystack.includes(queryLower)) continue;
		}
		if (matches.length >= SEARCH_LIMIT) {
			truncated = true;
			break;
		}
		matches.push({ ...summaryOf(note), snippet: snippetFor(note, queryTrim) });
	}
	return { matches, truncated };
}

function resolveWriteMeta(
	input: { title?: string; tags?: string[] },
	name: string,
	existing: Note | null,
): { title: string; tags: string[] } {
	const tags = input.tags !== undefined ? normalizeTags(input.tags) : { ok: true as const, tags: existing?.tags ?? [] };
	if (!tags.ok) throw new MemoryError("invalid_tags", tags.error);
	const title =
		input.title !== undefined
			? normalizeTitle(input.title, name)
			: existing
				? normalizeTitle(existing.title, name)
				: defaultTitle(name);
	return { title, tags: tags.tags };
}

export async function writeNote(dir: string, input: WriteInput): Promise<WriteResult> {
	const name = validateNoteName(input.name);
	if (typeof input.body !== "string") throw new MemoryError("invalid_input", "write needs content (the note body).");
	const nextBytes = assertBodySize(input.body, name);
	const path = notePath(dir, name);
	const raw = await readRawIfExists(path);
	let existing: Note | null = null;
	let existingBodyBytes = 0;
	if (raw !== null) {
		const parsed = parseNote(raw, name);
		if (!parsed.ok) {
			if (!input.force) {
				throw new MemoryError(
					"invalid_frontmatter",
					`Memory "${name}" exists with invalid frontmatter (${parsed.error}). Pass force: true to overwrite it.`,
					{ name, existingBytes: Buffer.byteLength(raw, "utf8"), nextBytes },
				);
			}
			existingBodyBytes = Buffer.byteLength(raw, "utf8");
		} else {
			existing = parsed.note;
			existingBodyBytes = bodyBytes(existing.body);
			if (existingBodyBytes > 0 && !input.force) {
				const delta = nextBytes - existingBodyBytes;
				const deltaText = delta === 0 ? "same size" : delta > 0 ? `+${delta} bytes` : `${delta} bytes`;
				throw new MemoryError(
					"replace_requires_force",
					`memory "${name}" already holds ${existingBodyBytes} bytes; write would replace it with ${nextBytes} bytes (${deltaText}). Pass force: true to replace it, or use append.`,
					{ name, existingBytes: existingBodyBytes, nextBytes, delta },
				);
			}
		}
	}
	const { title, tags } = resolveWriteMeta(input, name, existing);
	const updated = new Date().toISOString();
	const note: Note = { name, title, tags, updated, body: input.body };
	await writeAtomic(path, encodeNote(note));
	const result: WriteResult = {
		action: existing || raw !== null ? "updated" : "created",
		name,
		title,
		tags,
		updated,
		bytes: nextBytes,
	};
	if (raw !== null) {
		result.previousBytes = existingBodyBytes;
		result.delta = nextBytes - existingBodyBytes;
	}
	return result;
}

export async function appendNote(dir: string, input: AppendInput): Promise<WriteResult> {
	const name = validateNoteName(input.name);
	if (typeof input.body !== "string") throw new MemoryError("invalid_input", "append needs content (the text to append).");
	const path = notePath(dir, name);
	const raw = await readRawIfExists(path);
	let existing: Note | null = null;
	let previousBytes: number | undefined;
	if (raw !== null) {
		const parsed = parseNote(raw, name);
		if (!parsed.ok) {
			throw new MemoryError("invalid_frontmatter", `Memory "${name}" has invalid frontmatter: ${parsed.error}`, { name });
		}
		existing = parsed.note;
		previousBytes = bodyBytes(existing.body);
	}
	const body = existing ? `${existing.body}${input.body}` : input.body;
	const nextBytes = assertBodySize(body, name);
	const { title, tags } = resolveWriteMeta(input, name, existing);
	const updated = new Date().toISOString();
	const note: Note = { name, title, tags, updated, body };
	await writeAtomic(path, encodeNote(note));
	return {
		action: existing ? "updated" : "created",
		name,
		title,
		tags,
		updated,
		bytes: nextBytes,
		...(previousBytes !== undefined ? { previousBytes, delta: nextBytes - previousBytes } : {}),
	};
}

export async function saveEditedNote(dir: string, rawName: string, rawText: string): Promise<Note> {
	const name = validateNoteName(rawName);
	if (typeof rawText !== "string") throw new MemoryError("invalid_input", "edited note must be text.");
	const parsed = parseNote(rawText, name);
	if (!parsed.ok) throw new MemoryError("invalid_frontmatter", `Cannot save "${name}": ${parsed.error}`, { name });
	assertBodySize(parsed.note.body, name);
	const tags = normalizeTags(parsed.note.tags);
	if (!tags.ok) throw new MemoryError("invalid_tags", tags.error);
	const note: Note = {
		...parsed.note,
		title: normalizeTitle(parsed.note.title, name),
		tags: tags.tags,
		updated: new Date().toISOString(),
	};
	await writeAtomic(notePath(dir, name), encodeNote(note));
	return note;
}

export async function deleteNote(dir: string, raw: string): Promise<{ name: string }> {
	const name = validateNoteName(raw);
	const path = notePath(dir, name);
	try {
		await unlink(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			throw new MemoryError("not_found", `Memory not found: ${name}`, { name });
		}
		throw new MemoryError("write_failed", `Cannot delete memory: ${(error as Error).message}`);
	}
	return { name };
}

export function formatNoteDisplay(note: Note): string {
	const tags = note.tags.length > 0 ? note.tags.join(", ") : "(none)";
	const lines = [
		note.title,
		`name: ${note.name}`,
		`tags: ${tags}`,
		`updated: ${note.updated || "unknown"}`,
		`size: ${bodyBytes(note.body)} bytes`,
		"",
		note.body,
	];
	return lines.join("\n");
}

export function noteSummaryLabel(summary: NoteSummary): string {
	const tags = summary.tags.length > 0 ? ` [${summary.tags.join(", ")}]` : "";
	return `${summary.name} - ${summary.title}${tags} (${summary.bytes} B)`;
}
