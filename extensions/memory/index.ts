/**
 * Memory extension
 *
 * Project-scoped notes stored outside the repository under the Pi agent
 * directory, keyed by the canonical git root (or cwd outside git). Notes are
 * Markdown with title/tags/updated frontmatter and one file per note.
 *
 * Usage:
 *   /memory                 pick a note to View, Edit, or Delete (TUI)
 *
 * The `memory` tool exposes list, read, search, write, append, and delete for
 * the model. `write` to an existing non-empty note requires `force: true` and
 * reports the old/new byte counts; `append` adds text without replacing.
 * Memory is project-global, not session- or branch-scoped: `/tree` and `/fork`
 * do not roll it back. Writes are serialized with Pi's file mutation queue and
 * committed with temp-file + rename.
 *
 * Derived from [tontinton/maki
 * `plugins/memory/init.lua`](https://github.com/tontinton/maki/blob/main/plugins/memory/init.lua)
 * (MIT, Copyright (c) 2026 Tony Solomonik) — file-backed project notes with
 * frontmatter, a replace-size guard, and a view/edit/delete picker in
 * extension-only TypeScript.
 */

import { StringEnum } from "@earendil-works/pi-ai";
import {
	getAgentDir,
	withFileMutationQueue,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import {
	appendNote,
	deleteNote,
	formatNoteDisplay,
	listNotes,
	loadNote,
	MemoryError,
	notePath,
	noteSummaryLabel,
	projectMemoryDir,
	readRawNote,
	saveEditedNote,
	searchNotes,
	writeNote,
} from "./storage.ts";
import { createNoteViewer } from "./viewer.ts";

const MemoryParams = Type.Object({
	action: StringEnum(["list", "read", "search", "write", "append", "delete"] as const),
	name: Type.Optional(Type.String({ description: "Note name (lowercase slug, without .md)." })),
	content: Type.Optional(Type.String({ description: "Note body for write, or text to add for append." })),
	title: Type.Optional(Type.String({ description: "Display title; defaults to the note name or existing title." })),
	tags: Type.Optional(Type.Array(Type.String(), { description: "Tags to attach; write keeps existing tags when omitted." })),
	query: Type.Optional(Type.String({ description: "Case-insensitive text to find in name, title, tags, or body." })),
	tag: Type.Optional(Type.String({ description: "Exact tag filter (case-insensitive) for list/search." })),
	force: Type.Optional(Type.Boolean({ description: "Required to replace an existing non-empty note with write." })),
});

function memoryDir(ctx: ExtensionContext): string {
	return projectMemoryDir(getAgentDir(), ctx.cwd);
}

function failure(error: unknown) {
	if (error instanceof MemoryError) {
		return {
			content: [{ type: "text" as const, text: error.message }],
			details: { error: error.message, code: error.code, ...error.details },
			isError: true,
		};
	}
	const message = error instanceof Error ? error.message : String(error);
	return {
		content: [{ type: "text" as const, text: message }],
		details: { error: message, code: "unexpected" },
		isError: true,
	};
}

function signedDelta(delta: number): string {
	return delta > 0 ? `+${delta}` : String(delta);
}

function resultText(result: Awaited<ReturnType<typeof writeNote>>): string {
	if (result.action === "created") {
		return `Created memory "${result.name}" (${result.bytes} bytes${result.tags.length ? `; tags: ${result.tags.join(", ")}` : ""}).`;
	}
	const delta = result.delta === undefined ? "" : `, ${signedDelta(result.delta)} bytes`;
	return `Updated memory "${result.name}" (${result.previousBytes ?? 0} -> ${result.bytes} bytes${delta}).`;
}

async function queued<T>(dir: string, name: string, task: () => Promise<T>): Promise<T> {
	const path = notePath(dir, name);
	return withFileMutationQueue(path, task);
}

function summaryLines(matches: Awaited<ReturnType<typeof listNotes>>["notes"]): string {
	return matches.map(noteSummaryLabel).join("\n");
}

export default function memoryExtension(pi: ExtensionAPI) {
	pi.registerTool({
		name: "memory",
		label: "Memory",
		description:
			"Read, search, write, append, and delete project-scoped memory notes stored outside the repository. Notes have a title, tags, frontmatter, and a Markdown body. Use list/read/search to recall project gotchas and decisions. write replaces an existing non-empty note only with force: true and reports the size change; use append to add without replacing.",
		promptSnippet: "Save and recall project-scoped notes and gotchas",
		promptGuidelines: [
			"Use memory to save non-obvious project gotchas, build quirks, and architecture decisions that future sessions should know.",
			"Use memory list or search before writing so related notes are updated or extended rather than duplicated.",
		],
		parameters: MemoryParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const dir = memoryDir(ctx);
			try {
				switch (params.action) {
					case "list": {
						const { notes, warnings } = await listNotes(dir);
						const text =
							notes.length === 0
								? "No memories saved for this project."
								: summaryLines(notes);
						return {
							content: [{ type: "text", text }],
							details: { notes, warnings },
						};
					}
					case "read": {
						if (!params.name) throw new MemoryError("invalid_input", "read needs a name.");
						const note = await loadNote(dir, params.name);
						return {
							content: [{ type: "text", text: formatNoteDisplay(note) }],
							details: {
								note: {
									name: note.name,
									title: note.title,
									tags: note.tags,
									updated: note.updated,
									bytes: Buffer.byteLength(note.body, "utf8"),
								},
							},
						};
					}
					case "search": {
						const result = await searchNotes(dir, params.query ?? "", params.tag);
						if (result.matches.length === 0) {
							return {
								content: [{ type: "text", text: "No memories matched." }],
								details: result,
							};
						}
						const text = result.matches
							.map((match) => `${noteSummaryLabel(match)}\n  ${match.snippet}`)
							.join("\n");
						return {
							content: [
								{
									type: "text",
									text: result.truncated ? `${text}\n[more matches truncated]` : text,
								},
							],
							details: result,
						};
					}
					case "write": {
						if (!params.name) throw new MemoryError("invalid_input", "write needs a name.");
						if (typeof params.content !== "string") {
							throw new MemoryError("invalid_input", "write needs content (the note body).");
						}
						const result = await queued(dir, params.name, () =>
							writeNote(dir, {
								name: params.name!,
								body: params.content!,
								title: params.title,
								tags: params.tags,
								force: params.force === true,
							}),
						);
						return {
							content: [{ type: "text", text: resultText(result) }],
							details: result,
						};
					}
					case "append": {
						if (!params.name) throw new MemoryError("invalid_input", "append needs a name.");
						if (typeof params.content !== "string") {
							throw new MemoryError("invalid_input", "append needs content (the text to append).");
						}
						const result = await queued(dir, params.name, () =>
							appendNote(dir, {
								name: params.name!,
								body: params.content!,
								title: params.title,
								tags: params.tags,
							}),
						);
						return {
							content: [{ type: "text", text: resultText(result) }],
							details: result,
						};
					}
					case "delete": {
						if (!params.name) throw new MemoryError("invalid_input", "delete needs a name.");
						const deleted = await queued(dir, params.name, () => deleteNote(dir, params.name!));
						return {
							content: [{ type: "text", text: `Deleted memory "${deleted.name}".` }],
							details: deleted,
						};
					}
					default:
						throw new MemoryError("invalid_input", `Unknown action: ${String(params.action)}.`);
				}
			} catch (error) {
				return failure(error);
			}
		},
	});

	pi.registerCommand("memory", {
		description: "View, edit, or delete project memory notes",
		handler: async (_args, ctx) => {
			if (!ctx.hasUI) {
				ctx.ui.notify("memory: /memory needs interactive UI; the memory tool also lists notes.", "warning");
				return;
			}
			const dir = memoryDir(ctx);
			while (true) {
				let listing;
				try {
					listing = await listNotes(dir);
				} catch (error) {
					ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
					return;
				}
				const { notes, warnings } = listing;
				if (warnings.length > 0) {
					ctx.ui.notify(`memory: ${warnings.join("; ")}`, "warning");
				}
				if (notes.length === 0) {
					ctx.ui.notify("No memories saved for this project.", "info");
					return;
				}
				const labels = notes.map(noteSummaryLabel);
				const choice = await ctx.ui.select("Project memory", [...labels, "Close"]);
				if (!choice || choice === "Close") return;
				const index = labels.indexOf(choice);
				const summary = index >= 0 ? notes[index] : undefined;
				if (!summary) continue;

				const action = await ctx.ui.select(`${summary.name} - ${summary.title}`, [
					"View",
					"Edit",
					"Delete",
					"Back",
				]);
				if (!action || action === "Back") continue;

				if (action === "View") {
					try {
						const note = await loadNote(dir, summary.name);
						await ctx.ui.custom<boolean>((tui, theme, keybindings, done) =>
							createNoteViewer(
								summary.name,
								formatNoteDisplay(note),
								tui,
								theme,
								keybindings,
								() => done(true),
							),
						);
					} catch (error) {
						ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
					}
					continue;
				}

				if (action === "Edit") {
					try {
						const raw = await readRawNote(dir, summary.name);
						const edited = await ctx.ui.editor(`Edit memory: ${summary.name}`, raw);
						if (edited === undefined) continue;
						const saved = await queued(dir, summary.name, () =>
							saveEditedNote(dir, summary.name, edited),
						);
						ctx.ui.notify(`Saved memory "${saved.name}" (${Buffer.byteLength(saved.body, "utf8")} bytes).`, "info");
					} catch (error) {
						ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
					}
					continue;
				}

				if (action === "Delete") {
					const confirmed = await ctx.ui.confirm(
						`Delete memory "${summary.name}"?`,
						"This removes the note file and cannot be undone.",
					);
					if (!confirmed) continue;
					try {
						await queued(dir, summary.name, () => deleteNote(dir, summary.name));
						ctx.ui.notify(`Deleted memory "${summary.name}".`, "info");
					} catch (error) {
						ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
					}
				}
			}
		},
	});
}
