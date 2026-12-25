/**
 * Minimal note frontmatter for project memory.
 *
 * The file format is Markdown with a small YAML-compatible frontmatter block:
 *
 *   ---
 *   title: "Build gotchas"
 *   tags: ["build", "mise"]
 *   updated: "2026-01-01T00:00:00.000Z"
 *   ---
 *
 *   body...
 *
 * Values are encoded as JSON strings/arrays, which are valid YAML flow values
 * and need no YAML dependency. Unknown external frontmatter lines are ignored
 * on read; writes always emit the fixed schema.
 */

export const MAX_TAGS = 50;
export const MAX_TAG_CHARS = 64;
export const MAX_TITLE_CHARS = 120;

export interface NoteMeta {
	title: string;
	tags: string[];
	updated: string;
}

export interface Note extends NoteMeta {
	name: string;
	body: string;
}

export type ParseNoteResult = { ok: true; note: Note } | { ok: false; error: string };

function controlChars(text: string): boolean {
	return /[\x00-\x1f\x7f]/.test(text);
}

export function defaultTitle(name: string): string {
	return name.replace(/[-_.]+/g, " ").trim() || name;
}

export function normalizeTitle(raw: string | undefined, fallback: string): string {
	const value = (raw ?? "").replace(/\s+/g, " ").trim();
	if (!value) return defaultTitle(fallback);
	if (controlChars(value)) return defaultTitle(fallback);
	return value.length > MAX_TITLE_CHARS ? value.slice(0, MAX_TITLE_CHARS).trimEnd() : value;
}

export function normalizeTags(raw: readonly string[] | undefined): { ok: true; tags: string[] } | { ok: false; error: string } {
	if (!raw) return { ok: true, tags: [] };
	const tags: string[] = [];
	const seen = new Set<string>();
	for (const item of raw) {
		if (typeof item !== "string") return { ok: false, error: "tags must be strings" };
		const tag = item.trim();
		if (!tag) continue;
		if (controlChars(tag)) return { ok: false, error: `tag contains control characters: ${JSON.stringify(tag)}` };
		if (tag.length > MAX_TAG_CHARS) {
			return { ok: false, error: `tag is longer than ${MAX_TAG_CHARS} characters: ${JSON.stringify(tag)}` };
		}
		const key = tag.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		tags.push(tag);
		if (tags.length > MAX_TAGS) return { ok: false, error: `too many tags (max ${MAX_TAGS})` };
	}
	return { ok: true, tags };
}

export function encodeNote(note: Note): string {
	const title = normalizeTitle(note.title, note.name);
	const tags = normalizeTags(note.tags);
	const safeTags = tags.ok ? tags.tags : [];
	return [
		"---",
		`title: ${JSON.stringify(title)}`,
		`tags: ${JSON.stringify(safeTags)}`,
		`updated: ${JSON.stringify(note.updated)}`,
		"---",
		note.body,
	].join("\n");
}

function parseScalar(value: string): string {
	const trimmed = value.trim();
	if (trimmed.startsWith('"') || trimmed.startsWith("[")) {
		try {
			const parsed = JSON.parse(trimmed);
			if (typeof parsed === "string") return parsed;
		} catch {
			// Fall through to the forgiving scalar path.
		}
	}
	return trimmed.replace(/^["']|["']$/g, "");
}

function parseTagsValue(value: string): string[] | { error: string } {
	const trimmed = value.trim();
	if (!trimmed) return [];
	if (trimmed.startsWith("[")) {
		try {
			const parsed: unknown = JSON.parse(trimmed);
			if (!Array.isArray(parsed)) return { error: "tags frontmatter must be a list" };
			const tags = normalizeTags(parsed as string[]);
			return tags.ok ? tags.tags : { error: tags.error };
		} catch {
			// Accept a hand-edited flow list such as [build, mise].
		}
	}
	const inner = trimmed.replace(/^\[/, "").replace(/\]$/, "");
	const parts = inner
		.split(",")
		.map((part) => part.trim().replace(/^["']|["']$/g, ""))
		.filter(Boolean);
	const tags = normalizeTags(parts);
	return tags.ok ? tags.tags : { error: tags.error };
}

export function parseNote(raw: string, name: string): ParseNoteResult {
	if (!/^---\r?\n/.test(raw)) {
		return {
			ok: true,
			note: { name, title: defaultTitle(name), tags: [], updated: "", body: raw },
		};
	}
	const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw);
	if (!match) return { ok: false, error: "unterminated frontmatter (missing closing ---)" };
	const metaText = match[1] ?? "";
	const body = raw.slice(match[0].length);
	let title: string | undefined;
	let tags: string[] = [];
	let updated = "";

	for (const line of metaText.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const colon = trimmed.indexOf(":");
		if (colon < 0) continue;
		const key = trimmed.slice(0, colon).trim().toLowerCase();
		const value = trimmed.slice(colon + 1).trim();
		if (key === "title") title = parseScalar(value);
		else if (key === "updated") updated = parseScalar(value);
		else if (key === "tags") {
			const parsed = parseTagsValue(value);
			if (!Array.isArray(parsed)) return { ok: false, error: parsed.error };
			tags = parsed;
		}
	}

	return {
		ok: true,
		note: {
			name,
			title: normalizeTitle(title, name),
			tags,
			updated,
			body,
		},
	};
}
