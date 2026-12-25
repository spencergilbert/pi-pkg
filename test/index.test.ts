import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { emptySkeleton } from "../extensions/index/extract.ts";
import { renderSkeleton, truncateIndexText } from "../extensions/index/format.ts";
import indexExtension from "../extensions/index/index.ts";
import { indexFile, MAX_FILE_BYTES } from "../extensions/index/indexer.ts";
import { detectLanguage } from "../extensions/index/languages.ts";

const fixtures = join(import.meta.dirname, "fixtures", "index");

test("detectLanguage maps the supported extensions and bash dotfiles", () => {
	assert.equal(detectLanguage("main.go")?.id, "go");
	assert.equal(detectLanguage("app.js")?.id, "javascript");
	assert.equal(detectLanguage("app.mjs")?.id, "javascript");
	assert.equal(detectLanguage("lib.ts")?.id, "typescript");
	assert.equal(detectLanguage("view.tsx")?.id, "tsx");
	assert.equal(detectLanguage("script.py")?.id, "python");
	assert.equal(detectLanguage("run.sh")?.id, "bash");
	assert.equal(detectLanguage("/home/me/.bashrc")?.id, "bash");
	assert.equal(detectLanguage("main.rs"), null);
	assert.equal(detectLanguage("main.tf"), null);
});

test("Go fixture returns imports, types, methods, fields, and constants with ranges", async () => {
	const result = await indexFile(join(fixtures, "sample.go"));
	assert.equal(result.ok, true);
	if (!result.ok) return;
	assert.equal(result.language.id, "go");
	assert.match(result.text, /^imports:$/m);
	assert.match(result.text, /import \("fmt", "os"\) \[3-6\]/);
	assert.match(result.text, /type Point struct \[11-14\]/);
	assert.match(result.text, /X int \[12\]/);
	assert.match(result.text, /Read\(p \[\]byte\) \(int, error\) \[17\]/);
	assert.match(result.text, /func \(p \*Point\) Distance\(\) float64 \[22-24\]/);
	assert.match(result.text, /const MaxRetries = 3 \[8\]/);
	assert.match(result.text, /var GlobalVar = "hello" \[9\]/);
});

test("TypeScript fixture returns interfaces, types, classes, methods, and functions", async () => {
	const result = await indexFile(join(fixtures, "sample.ts"));
	assert.equal(result.ok, true);
	if (!result.ok) return;
	assert.equal(result.language.id, "typescript");
	assert.match(result.text, /import \{ Request, Response \} from "express"; \[1\]/);
	assert.match(result.text, /export interface Config \[4-7\]/);
	assert.match(result.text, /port: number \[5\]/);
	assert.match(result.text, /export class Service \[13-19\]/);
	assert.match(result.text, /process\(input: string\): string \[15-17\]/);
	assert.match(result.text, /export function handler\(req: Request\): Response \[21-23\]/);
	assert.match(result.text, /export const PORT: number = 3000 \[11\]/);
});

test("TSX, JSX-capable JS, and JavaScript fixtures fold signatures and JSX", async () => {
	const tsx = await indexFile(join(fixtures, "sample.tsx"));
	assert.equal(tsx.ok, true);
	if (tsx.ok) {
		assert.match(tsx.text, /export const App = \(\{ label \}: Props\) => \[8-10\]/);
		assert.match(tsx.text, /export default function Page\(props: Props\) \[12-14\]/);
		assert.match(tsx.text, /export class Widget extends React\.Component<Props> \[16-20\]/);
		assert.match(tsx.text, /render\(\) \[17-19\]/);
	}
	const js = await indexFile(join(fixtures, "sample.js"));
	assert.equal(js.ok, true);
	if (js.ok) {
		assert.match(js.text, /class Store \[8-11\]/);
		assert.match(js.text, /constructor\(\) \[9\]/);
		assert.match(js.text, /function greet\(name\) \[4-6\]/);
	}
});

test("Python fixture handles decorators, classes, methods, functions, and constants", async () => {
	const result = await indexFile(join(fixtures, "sample.py"));
	assert.equal(result.ok, true);
	if (!result.ok) return;
	assert.match(result.text, /import os \[2\]/);
	assert.match(result.text, /from typing import Optional \[3\]/);
	assert.match(result.text, /@dataclass class MyClass \[8-10\]/);
	assert.match(result.text, /@staticmethod validate\(token: str\) -> bool \[15-17\]/);
	assert.match(result.text, /process\(data: list\) -> dict \[19-20\]/);
	assert.match(result.text, /MAX_RETRIES = 3 \[5\]/);
	assert.doesNotMatch(result.text, /my_var/);
});

test("Bash fixture returns functions and uppercase/exported assignments", async () => {
	const result = await indexFile(join(fixtures, "sample.sh"));
	assert.equal(result.ok, true);
	if (!result.ok) return;
	assert.equal(result.language.id, "bash");
	assert.match(result.text, /my_func\(\) \[6-8\]/);
	assert.match(result.text, /process\(\) \[10-12\]/);
	assert.match(result.text, /MAX_RETRIES=5 \[3\]/);
	assert.match(result.text, /LOG_DIR="\/var\/log" \[4\]/);
});

test("unicode before a declaration does not shift UTF-16 source ranges", async () => {
	const result = await indexFile(join(fixtures, "unicode.ts"));
	assert.equal(result.ok, true);
	if (!result.ok) return;
	assert.match(result.text, /export interface AfterUnicode \[3-5\]/);
	assert.match(result.text, /export async function afterUnicode\(value: string\): Promise<string> \[6-8\]/);
	assert.doesNotMatch(result.text, /\} exp/);
});

test("unsupported, missing, directory, binary, oversized, and syntax-error files fall back cleanly", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-index-test-"));
	try {
		const unsupported = join(dir, "main.rs");
		await writeFile(unsupported, "fn main() {}\n");
		const unsupportedResult = await indexFile(unsupported);
		assert.equal(unsupportedResult.ok, false);
		if (!unsupportedResult.ok) {
			assert.equal(unsupportedResult.code, "unsupported");
			assert.match(unsupportedResult.error, /Use read instead/);
		}

		const missing = await indexFile(join(dir, "missing.ts"));
		assert.equal(missing.ok, false);
		if (!missing.ok) assert.equal(missing.code, "not_found");

		const directory = await indexFile(dir);
		assert.equal(directory.ok, false);
		if (!directory.ok) assert.equal(directory.code, "directory");

		const binary = join(dir, "binary.ts");
		await writeFile(binary, Buffer.from([0x66, 0x00, 0x6f]));
		const binaryResult = await indexFile(binary);
		assert.equal(binaryResult.ok, false);
		if (!binaryResult.ok) assert.equal(binaryResult.code, "binary");

		const huge = join(dir, "huge.ts");
		await writeFile(huge, Buffer.alloc(MAX_FILE_BYTES + 1, 0x61));
		const hugeResult = await indexFile(huge);
		assert.equal(hugeResult.ok, false);
		if (!hugeResult.ok) assert.equal(hugeResult.code, "too_large");

		const broken = join(dir, "broken.ts");
		await writeFile(broken, "export function broken( {\n  return\n");
		const brokenResult = await indexFile(broken);
		assert.equal(brokenResult.ok, false);
		if (!brokenResult.ok) {
			assert.equal(brokenResult.code, "syntax");
			assert.match(brokenResult.error, /syntax errors.*read/i);
		}

		const empty = join(dir, "empty.py");
		await writeFile(empty, "");
		const emptyResult = await indexFile(empty);
		assert.equal(emptyResult.ok, true);
		if (emptyResult.ok) assert.match(emptyResult.text, /nothing to index.*use read/i);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("rendering caps long lines and total output with explicit markers", () => {
	const item = { text: "x".repeat(100), startLine: 1, endLine: 1 };
	assert.match(truncateIndexText(item.text, 20).text, /\[truncated\]$/);
	const skeleton = {
		...emptySkeleton(),
		functions: [
			{ text: "f()", startLine: 1, endLine: 2 },
			{ text: "g()", startLine: 4, endLine: 5 },
		],
	};
	const rendered = renderSkeleton(skeleton, { maxLines: 2 });
	assert.equal(rendered.truncated, true);
	assert.match(rendered.text, /\.\.\. \[output truncated\]/);
	assert.equal(rendered.text.split("\n").length, 2);
});

test("the extension registers index and returns tool errors through the result", async () => {
	const tools = new Map<string, Record<string, unknown>>();
	const pi = {
		registerTool(tool: Record<string, unknown> & { name: string }) {
			tools.set(tool.name, tool);
		},
	} as unknown as ExtensionAPI;
	indexExtension(pi);
	const tool = tools.get("index");
	assert.ok(tool);
	assert.match(String(tool.description), /before read/i);
	const execute = tool.execute as (
		id: string,
		params: { path: string },
		signal: undefined,
		update: undefined,
		ctx: { cwd: string },
	) => Promise<{ content: { text: string }[]; details: Record<string, unknown>; isError?: boolean }>;

	const ok = await execute("1", { path: join(fixtures, "sample.js") }, undefined, undefined, { cwd: fixtures });
	assert.equal(ok.isError, undefined);
	assert.match(ok.content[0]?.text ?? "", /function greet\(name\)/);

	const failed = await execute("2", { path: "missing.ts" }, undefined, undefined, { cwd: fixtures });
	assert.equal(failed.isError, true);
	assert.match(failed.content[0]?.text ?? "", /File not found/);
});
