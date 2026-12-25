/**
 * Index extension
 *
 * Adds one read-only `index` tool that returns a compact skeleton of a single
 * source file: imports, type definitions, class/function signatures, and their
 * inclusive `[start-end]` line ranges. Use it before `read`, then read only
 * the relevant range. It does not override or replace built-in `read`.
 *
 * Supported languages in this pass: Go, JavaScript, TypeScript, TSX, Python,
 * and Bash, using the grammars bundled with `tree-sitter-wasms`. Unsupported
 * files, binary files, files over 2 MB, and files with syntax errors return an
 * error directing the model to `read`; there is no partial or silent fallback.
 *
 * Derived from [tontinton/maki
 * `plugins/index/indexer.lua`](https://github.com/tontinton/maki/blob/main/plugins/index/indexer.lua)
 * (MIT, Copyright (c) 2026 Tony Solomonik) — rewritten for Pi as an
 * extension-only TypeScript tool on web-tree-sitter, with lazy WASM grammar
 * loading, a smaller initial language set, and line-range formatting.
 */

import { resolve } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { indexFile } from "./indexer.ts";

const IndexParams = Type.Object({
	path: Type.String({
		description: "Path to a single source file to index (relative to the working directory or absolute).",
	}),
});

export default function indexExtension(pi: ExtensionAPI) {
	pi.registerTool({
		name: "index",
		label: "Index",
		description:
			"Return a compact skeleton of a source file: imports, type definitions, function and class signatures, and structure with [start-end] line ranges. Supported languages: Go, JavaScript, TypeScript, TSX, Python, and Bash. Use this before read to locate the code, then read targeted ranges. Unsupported languages, binary files, oversized files, and syntax errors return an error directing you to read instead.",
		promptSnippet: "Get a source file skeleton with line ranges before reading it",
		promptGuidelines: [
			"Use index on supported source files before read to locate imports, types, signatures, and structure, then use read with offset/limit for the specific ranges you need.",
			"Use read instead when index reports an unsupported language, binary file, oversized file, or syntax error.",
		],
		parameters: IndexParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const path = resolve(ctx.cwd, params.path);
			const result = await indexFile(path);
			if (!result.ok) {
				return {
					content: [{ type: "text", text: result.error }],
					details: { error: result.error, code: result.code, path },
					isError: true,
				};
			}
			return {
				content: [{ type: "text", text: result.text }],
				details: {
					path,
					language: result.language.id,
					bytes: result.bytes,
					lines: result.lines,
					truncated: result.truncated,
				},
			};
		},
	});
}
