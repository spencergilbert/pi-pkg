import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
	defaultTitle,
	encodeNote,
	normalizeTags,
	normalizeTitle,
	parseNote,
	type Note,
} from "../extensions/memory/frontmatter.ts";
import memoryExtension from "../extensions/memory/index.ts";
import {
	appendNote,
	deleteNote,
	findProjectRoot,
	listNotes,
	loadNote,
	MAX_BODY_BYTES,
	MemoryError,
	notePath,
	projectId,
	projectMemoryDir,
	saveEditedNote,
	searchNotes,
	validateNoteName,
	writeNote,
} from "../extensions/memory/storage.ts";
import { createNoteViewer } from "../extensions/memory/viewer.ts";

async function tempDir(prefix: string): Promise<string> {
	return mkdtemp(join(tmpdir(), prefix));
}

async function withTempDirs<T>(run: (root: string, agentDir: string) => Promise<T>): Promise<T> {
	const base = await tempDir("pi-memory-test-");
	const root = join(base, "repo");
	const agentDir = join(base, "agent");
	try {
		await mkdir(root, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		return await run(root, agentDir);
	} finally {
		await rm(base, { recursive: true, force: true });
	}
}

test("frontmatter round-trips quotes, unicode, and enclosing --- inside the body", () => {
	const note: Note = {
		name: "build-gotchas",
		title: 'Build "gotchas" & quirks',
		tags: ["Build", "Mise", "build"],
		updated: "2026-01-02T03:04:05.000Z",
		body: "first line\n---\nstill body\nlast",
	};
	const encoded = encodeNote(note);
	assert.match(encoded, /^---\n/);
	const parsed = parseNote(encoded, note.name);
	assert.equal(parsed.ok, true);
	if (!parsed.ok) return;
	assert.equal(parsed.note.title, note.title);
	assert.deepEqual(parsed.note.tags, ["Build", "Mise"]);
	assert.equal(parsed.note.body, note.body);
	assert.equal(parsed.note.updated, note.updated);
});

test("frontmatter tolerates plain notes and hand-edited flow tags, rejects unterminated blocks", () => {
	const plain = parseNote("just a body", "plain");
	assert.deepEqual(plain, {
		ok: true,
		note: { name: "plain", title: "plain", tags: [], updated: "", body: "just a body" },
	});
	const flow = parseNote('---\ntitle: Quirks\ntags: [build, "mise", build]\n---\nbody', "quirks");
	assert.equal(flow.ok, true);
	if (flow.ok) {
		assert.equal(flow.note.title, "Quirks");
		assert.deepEqual(flow.note.tags, ["build", "mise"]);
		assert.equal(flow.note.body, "body");
	}
	const broken = parseNote("---\ntitle: Missing close\nbody", "broken");
	assert.equal(broken.ok, false);
	if (!broken.ok) assert.match(broken.error, /unterminated frontmatter/);
});

test("tag and title validation is strict and bounded", () => {
	assert.deepEqual(normalizeTags([" a ", "A", "", "b"]), { ok: true, tags: ["a", "b"] });
	assert.equal(normalizeTags(["x".repeat(65)]).ok, false);
	assert.equal(normalizeTags(["bad\nline"]).ok, false);
	const many = Array.from({ length: 51 }, (_, index) => `t${index}`);
	assert.equal(normalizeTags(many).ok, false);
	assert.equal(normalizeTitle("   ", "build-gotchas"), "build gotchas");
	assert.equal(normalizeTitle("x".repeat(200), "n").length, 120);
	assert.equal(defaultTitle("a_b-c"), "a b c");
});

test("project keying uses the canonical git root and falls back to cwd outside git", async () => {
	await withTempDirs(async (root, agentDir) => {
		await mkdir(join(root, ".git"), { recursive: true });
		const nested = join(root, "packages", "app");
		await mkdir(nested, { recursive: true });
		assert.equal(findProjectRoot(nested), await realpath(root));
		assert.equal(projectMemoryDir(agentDir, nested), projectMemoryDir(agentDir, root));
		assert.match(projectId(root), /^[a-z0-9._-]+-[0-9a-f]{8}$/);

		const outside = join(agentDir, "outside");
		await mkdir(outside, { recursive: true });
		assert.equal(findProjectRoot(outside), await realpath(outside));
		assert.notEqual(projectMemoryDir(agentDir, outside), projectMemoryDir(agentDir, root));
		assert.ok(projectMemoryDir(agentDir, outside).startsWith(join(agentDir, "memory", "projects")));
	});
});

test("note names are validated and cannot escape the project directory", async () => {
	await withTempDirs(async (root) => {
		const dir = join(root, "notes");
		assert.equal(validateNoteName("build-gotchas.md"), "build-gotchas");
		assert.throws(() => validateNoteName("../escape"), MemoryError);
		assert.throws(() => validateNoteName("Nested/Path"), MemoryError);
		assert.throws(() => validateNoteName(""), MemoryError);
		assert.equal(notePath(dir, "build-gotchas"), join(dir, "build-gotchas.md"));
	});
});

test("write creates, guards replacement with force, reports sizes, and append extends", async () => {
	await withTempDirs(async (root) => {
		const dir = join(root, "memory");
		const created = await writeNote(dir, {
			name: "build-gotchas.md",
			title: "Build gotchas",
			tags: ["build", "Mise"],
			body: "first note\n",
		});
		assert.equal(created.action, "created");
		assert.equal(created.name, "build-gotchas");
		assert.equal(created.bytes, 11);

		const before = await readFile(notePath(dir, "build-gotchas"), "utf8");
		await assert.rejects(
			() => writeNote(dir, { name: "build-gotchas", body: "short" }),
			(error: unknown) => {
				assert.ok(error instanceof MemoryError);
				assert.equal(error.code, "replace_requires_force");
				assert.match(error.message, /already holds 11 bytes/);
				assert.match(error.message, /replace it with 5 bytes \(-6 bytes\)/);
				assert.equal(error.details?.existingBytes, 11);
				assert.equal(error.details?.nextBytes, 5);
				return true;
			},
		);
		assert.equal(await readFile(notePath(dir, "build-gotchas"), "utf8"), before);

		const replaced = await writeNote(dir, {
			name: "build-gotchas",
			body: "much longer replacement body\n",
			force: true,
			tags: ["build"],
		});
		assert.equal(replaced.action, "updated");
		assert.equal(replaced.previousBytes, 11);
		assert.equal(replaced.bytes, Buffer.byteLength("much longer replacement body\n"));
		assert.equal(replaced.title, "Build gotchas");
		assert.deepEqual(replaced.tags, ["build"]);

		const appended = await appendNote(dir, { name: "build-gotchas", body: "second\n" });
		assert.equal(appended.action, "updated");
		assert.equal(appended.previousBytes, replaced.bytes);
		const note = await loadNote(dir, "build-gotchas");
		assert.equal(note.body, "much longer replacement body\nsecond\n");
		assert.deepEqual(note.tags, ["build"]);

		const newAppend = await appendNote(dir, { name: "fresh", body: "from append\n", tags: ["x"] });
		assert.equal(newAppend.action, "created");
		assert.equal((await loadNote(dir, "fresh")).body, "from append\n");
	});
});

test("size cap rejects oversized write/append and malformed frontmatter needs force", async () => {
	await withTempDirs(async (root) => {
		const dir = join(root, "memory");
		await assert.rejects(
			() => writeNote(dir, { name: "huge", body: "x".repeat(MAX_BODY_BYTES + 1) }),
			(error: unknown) => error instanceof MemoryError && error.code === "too_large",
		);
		await writeNote(dir, { name: "near", body: "x".repeat(MAX_BODY_BYTES - 1) });
		await assert.rejects(
			() => appendNote(dir, { name: "near", body: "yy" }),
			(error: unknown) => error instanceof MemoryError && error.code === "too_large",
		);
		await assert.rejects(
			() => loadNote(dir, "missing"),
			(error: unknown) => error instanceof MemoryError && error.code === "not_found",
		);

		await writeFile(join(dir, "broken.md"), "---\ntitle: unclosed\n");
		await assert.rejects(
			() => writeNote(dir, { name: "broken", body: "new" }),
			(error: unknown) => error instanceof MemoryError && error.code === "invalid_frontmatter",
		);
		const recovered = await writeNote(dir, { name: "broken", body: "recovered", force: true });
		assert.equal(recovered.action, "updated");
		assert.equal((await loadNote(dir, "broken")).body, "recovered");
	});
});

test("list and search cover names, titles, tags, and bodies with bounded snippets", async () => {
	await withTempDirs(async (root) => {
		const dir = join(root, "memory");
		await writeNote(dir, { name: "build", title: "Build tips", tags: ["mise"], body: "Use mise exec -- npm test\n" });
		await writeNote(dir, { name: "go", title: "Go notes", tags: ["go"], body: "tree-sitter bash failure was fixed\n" });
		await writeFile(join(dir, "bad name.md"), "ignored\n");
		await writeFile(join(dir, "broken-note.md"), "---\ntitle: no close\n");

		const listed = await listNotes(dir);
		assert.deepEqual(listed.notes.map((note) => note.name), ["build", "go"]);
		assert.equal(listed.warnings.length, 2);

		const byBody = await searchNotes(dir, "TREE-SITTER");
		assert.deepEqual(byBody.matches.map((match) => match.name), ["go"]);
		assert.match(byBody.matches[0]!.snippet, /tree-sitter bash failure/);

		const byTag = await searchNotes(dir, "", "MISE");
		assert.deepEqual(byTag.matches.map((match) => match.name), ["build"]);
		const tagQuery = await searchNotes(dir, "build", "go");
		assert.equal(tagQuery.matches.length, 0);
		await assert.rejects(
			() => searchNotes(dir, "", "  "),
			(error: unknown) => error instanceof MemoryError && error.code === "invalid_input",
		);
	});
});

test("delete removes a note and saving an edited file validates frontmatter", async () => {
	await withTempDirs(async (root) => {
		const dir = join(root, "memory");
		await writeNote(dir, { name: "edit-me", title: "Old", body: "old" });
		const edited = '---\ntitle: "New title"\ntags: ["x"]\nupdated: "old"\n---\nnew body';
		const saved = await saveEditedNote(dir, "edit-me", edited);
		assert.equal(saved.title, "New title");
		assert.deepEqual(saved.tags, ["x"]);
		assert.equal((await loadNote(dir, "edit-me")).body, "new body");
		await assert.rejects(
			() => saveEditedNote(dir, "edit-me", "---\nunterminated"),
			(error: unknown) => error instanceof MemoryError && error.code === "invalid_frontmatter",
		);
		assert.deepEqual(await deleteNote(dir, "edit-me"), { name: "edit-me" });
		await assert.rejects(
			() => deleteNote(dir, "edit-me"),
			(error: unknown) => error instanceof MemoryError && error.code === "not_found",
		);
	});
});

test("the memory tool enforces the replace guard and /memory is view/edit/delete only", async () => {
	await withTempDirs(async (root, agentDir) => {
		await mkdir(join(root, ".git"), { recursive: true });
		const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agentDir;
		try {
			const tools = new Map<string, Record<string, unknown>>();
			const commands = new Map<string, Record<string, unknown>>();
			const pi = {
				registerTool(tool: Record<string, unknown> & { name: string }) {
					tools.set(tool.name, tool);
				},
				registerCommand(name: string, options: Record<string, unknown>) {
					commands.set(name, options);
				},
			} as unknown as ExtensionAPI;
			memoryExtension(pi);

			const tool = tools.get("memory");
			assert.ok(tool);
			assert.match(String(tool.description), /force/);
			assert.ok(Array.isArray(tool.promptGuidelines));
			const execute = tool.execute as (
				id: string,
				params: Record<string, unknown>,
				signal: undefined,
				update: undefined,
				ctx: { cwd: string },
			) => Promise<{
				content: { text: string }[];
				details: Record<string, unknown>;
				isError?: boolean;
			}>;
			const ctx = { cwd: root };
			const created = await execute("1", { action: "write", name: "gotcha", content: "first", tags: ["a"] }, undefined, undefined, ctx);
			assert.equal(created.isError, undefined);
			assert.match(created.content[0]!.text, /Created memory/);

			const blocked = await execute("2", { action: "write", name: "gotcha", content: "x" }, undefined, undefined, ctx);
			assert.equal(blocked.isError, true);
			assert.equal(blocked.details.code, "replace_requires_force");
			assert.match(blocked.content[0]!.text, /Pass force: true/);

			const forced = await execute(
				"3",
				{ action: "write", name: "gotcha", content: "replacement", force: true },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(forced.isError, undefined);
			assert.match(forced.content[0]!.text, /Updated memory/);

			const read = await execute("4", { action: "read", name: "gotcha" }, undefined, undefined, ctx);
			assert.match(read.content[0]!.text, /replacement/);

			const search = await execute("5", { action: "search", query: "replace" }, undefined, undefined, ctx);
			assert.match(search.content[0]!.text, /gotcha/);

			const removed = await execute("6", { action: "delete", name: "gotcha" }, undefined, undefined, ctx);
			assert.match(removed.content[0]!.text, /Deleted memory/);

			const command = commands.get("memory");
			assert.ok(command);
			await execute("7", { action: "write", name: "pick-me", content: "body" }, undefined, undefined, ctx);
			const selects: string[][] = [];
			const responses = [
				noteLabelFromList(await listNotes(projectMemoryDir(agentDir, root))),
				"Back",
				"Close",
			];
			const fakeCtx = {
				cwd: root,
				hasUI: true,
				ui: {
					notify() {},
					async select(_title: string, options: string[]) {
						selects.push(options);
						return responses.shift();
					},
				},
			};
			const handler = command.handler as (args: string, ctx: unknown) => Promise<void>;
			await handler("", fakeCtx);
			assert.ok(selects[0]?.includes("Close"));
			assert.ok(!selects[0]?.some((entry) => /new|create/i.test(entry)));
			assert.deepEqual(selects[1], ["View", "Edit", "Delete", "Back"]);
		} finally {
			if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		}
	});
});

function noteLabelFromList(listing: { notes: { name: string; title: string; tags: string[]; bytes: number }[] }): string {
	const note = listing.notes[0]!;
	const tags = note.tags.length ? ` [${note.tags.join(", ")}]` : "";
	return `${note.name} - ${note.title}${tags} (${note.bytes} B)`;
}

test("the note viewer renders, scrolls, and closes on the cancel binding", () => {
	let done = false;
	let renders = 0;
	const content = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`).join("\n");
	const viewer = createNoteViewer(
		"sample",
		content,
		{ terminal: { rows: 10 }, requestRender: () => (renders += 1) },
		{ fg: (_color, text) => text },
		{ matches: (data, binding) => binding === "tui.select.cancel" && data === "\x1b" },
		() => (done = true),
	);
	const first = viewer.render(80);
	assert.match(first[0] ?? "", /Memory: sample/);
	assert.match(first.at(-1) ?? "", /lines 1-6 of 20/);
	viewer.handleInput("\x1b[B");
	const scrolled = viewer.render(80);
	assert.match(scrolled.at(-1) ?? "", /lines 2-7 of 20/);
	assert.ok(renders >= 1);
	viewer.handleInput("\x1b");
	assert.equal(done, true);
});
