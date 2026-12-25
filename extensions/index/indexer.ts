/**
 * WASM parser lifecycle and file validation for the index tool.
 *
 * Parsers are loaded lazily on the first call and cached per grammar. The
 * underlying web-tree-sitter initialization is shared across all grammars.
 */

import { readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

import { Language, Parser, type Tree } from "web-tree-sitter";

import { extractSkeleton } from "./extract.ts";
import { renderSkeleton, type RenderOptions, type RenderResult } from "./format.ts";
import {
	detectLanguage,
	grammarWasmName,
	languageSpec,
	unsupportedLanguageMessage,
	type GrammarId,
	type LanguageId,
	type LanguageSpec,
} from "./languages.ts";

export const MAX_FILE_BYTES = 2 * 1024 * 1024;

export interface IndexSourceResult extends RenderResult {
	hasError: boolean;
}

export type IndexFileResult =
	| {
			ok: true;
			language: LanguageSpec;
			text: string;
			truncated: boolean;
			bytes: number;
			lines: number;
	  }
	| {
			ok: false;
			code: "unsupported" | "not_found" | "directory" | "too_large" | "binary" | "unreadable" | "syntax";
			error: string;
	  };

let parserInit: Promise<void> | undefined;
const grammarCache = new Map<GrammarId, Promise<Language>>();

function packageDir(name: string): string {
	return dirname(createRequire(import.meta.url).resolve(name));
}

function wasmDirectory(): string {
	return join(packageDir("tree-sitter-wasms/package.json"), "out");
}

async function ensureParser(): Promise<void> {
	if (!parserInit) {
		const parserDir = packageDir("web-tree-sitter");
		parserInit = Parser.init({ locateFile: (file: string) => join(parserDir, file) }).catch((error) => {
			parserInit = undefined;
			throw error;
		});
	}
	await parserInit;
}

async function loadGrammar(grammar: GrammarId): Promise<Language> {
	await ensureParser();
	const cached = grammarCache.get(grammar);
	if (cached) return cached;
	const path = join(wasmDirectory(), grammarWasmName(grammar));
	const loading = Language.load(path).catch((error) => {
		grammarCache.delete(grammar);
		throw error;
	});
	grammarCache.set(grammar, loading);
	return loading;
}

export async function parseSourceTree(source: string, language: LanguageId): Promise<Tree> {
	const lang = await loadGrammar(languageSpec(language).grammar);
	const parser = new Parser();
	try {
		parser.setLanguage(lang);
		const tree = parser.parse(source);
		if (!tree) throw new Error("tree-sitter returned no tree");
		return tree;
	} finally {
		parser.delete();
	}
}

export async function indexSource(
	source: string,
	language: LanguageId,
	options: RenderOptions = {},
): Promise<IndexSourceResult> {
	const tree = await parseSourceTree(source, language);
	try {
		const buffer = Buffer.from(source, "utf8");
		const hasError = tree.rootNode.hasError;
		if (hasError) {
			return {
				text: "File has syntax errors; use read instead.",
				truncated: false,
				hasError: true,
			};
		}
		const skeleton = extractSkeleton(tree.rootNode, buffer, language);
		const rendered = renderSkeleton(skeleton, options);
		return { ...rendered, hasError: false };
	} finally {
		tree.delete();
	}
}

function isBinary(buffer: Buffer): boolean {
	const sample = buffer.subarray(0, Math.min(buffer.length, 8192));
	return sample.includes(0);
}

export async function indexFile(path: string, options: RenderOptions = {}): Promise<IndexFileResult> {
	let info;
	try {
		info = await stat(path);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return { ok: false, code: "not_found", error: `File not found: ${path}` };
		return { ok: false, code: "unreadable", error: `Cannot access ${path}: ${(error as Error).message}` };
	}
	if (!info.isFile()) {
		return { ok: false, code: "directory", error: `index expects a single file, not a directory: ${path}` };
	}
	const language = detectLanguage(path);
	if (!language) {
		return { ok: false, code: "unsupported", error: unsupportedLanguageMessage(path) };
	}
	const maxBytes = MAX_FILE_BYTES;
	if (info.size > maxBytes) {
		return {
			ok: false,
			code: "too_large",
			error: `File is ${info.size} bytes; index refuses files over ${maxBytes} bytes. Use read instead.`,
		};
	}

	let buffer: Buffer;
	try {
		buffer = await readFile(path);
	} catch (error) {
		return { ok: false, code: "unreadable", error: `Cannot read ${path}: ${(error as Error).message}` };
	}
	if (isBinary(buffer)) {
		return { ok: false, code: "binary", error: `File looks binary: ${path}. Use read instead.` };
	}

	const source = buffer.toString("utf8");
	let sourceResult: IndexSourceResult;
	try {
		sourceResult = await indexSource(source, language.id, options);
	} catch (error) {
		return {
			ok: false,
			code: "unreadable",
			error: `Cannot index ${path}: ${(error as Error).message}`,
		};
	}
	if (sourceResult.hasError) {
		return { ok: false, code: "syntax", error: sourceResult.text };
	}
	return {
		ok: true,
		language,
		text: sourceResult.text,
		truncated: sourceResult.truncated,
		bytes: buffer.byteLength,
		lines: source.split("\n").length,
	};
}
