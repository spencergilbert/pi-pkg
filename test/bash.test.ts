import assert from "node:assert/strict";
import test from "node:test";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
	bashFileToolNote,
	detectBashFileToolUses,
	formatFileToolNote,
	type FileToolUse,
} from "../extensions/bash/detector.ts";
import bashExtension from "../extensions/bash/index.ts";

const READ = { tool: "read", command: "cat" } as const;
const GREP = { tool: "grep", command: "grep" } as const;

function uses(result: FileToolUse[]): string[] {
	return result.map((use) => `${use.tool}:${use.command}`);
}

test("plain read commands with allowed flags are recognized", async () => {
	assert.deepEqual(uses(await detectBashFileToolUses("cat notes.txt")), ["read:cat"]);
	assert.deepEqual(uses(await detectBashFileToolUses("cat -n notes.txt")), ["read:cat"]);
	assert.deepEqual(uses(await detectBashFileToolUses("head -n 20 notes.txt")), ["read:head"]);
	assert.deepEqual(uses(await detectBashFileToolUses("head -20 notes.txt")), ["read:head"]);
	assert.deepEqual(uses(await detectBashFileToolUses("head -5 notes.txt")), ["read:head"]);
	assert.deepEqual(uses(await detectBashFileToolUses("tail -n 20 notes.txt")), ["read:tail"]);
	assert.deepEqual(uses(await detectBashFileToolUses("tail -20 notes.txt")), ["read:tail"]);
	assert.deepEqual(uses(await detectBashFileToolUses('sed -n "1,20p" notes.txt')), ["read:sed"]);
	assert.deepEqual(uses(await detectBashFileToolUses("sed -n '5p' notes.txt")), ["read:sed"]);
});

test("plain grep and rg commands with maki's allowed flags are recognized", async () => {
	assert.deepEqual(uses(await detectBashFileToolUses("grep foo file")), ["grep:grep"]);
	assert.deepEqual(uses(await detectBashFileToolUses('grep -rn "TODO" src')), ["grep:grep"]);
	assert.deepEqual(uses(await detectBashFileToolUses('grep -rE "x" .')), ["grep:grep"]);
	assert.deepEqual(uses(await detectBashFileToolUses('grep --include="*.ts" foo src')), ["grep:grep"]);
	assert.deepEqual(uses(await detectBashFileToolUses('rg --glob "*.ts" foo .')), ["grep:rg"]);
	assert.deepEqual(uses(await detectBashFileToolUses('rg -n -i "needle" src')), ["grep:rg"]);
});

test("the cmd | head special case is recognized only for a plain head sink", async () => {
	assert.deepEqual(uses(await detectBashFileToolUses("cat notes.txt | head -20")), ["read:cat"]);
	assert.deepEqual(uses(await detectBashFileToolUses("cat notes.txt | head -n 20")), ["read:cat"]);
	assert.deepEqual(uses(await detectBashFileToolUses("grep foo file | head")), ["grep:grep"]);
	assert.deepEqual(await detectBashFileToolUses("cat notes.txt | head -c 10"), []);
	assert.deepEqual(await detectBashFileToolUses("cat notes.txt | wc -l"), []);
	assert.deepEqual(await detectBashFileToolUses("grep foo file | sort"), []);
});

test("glue commands and non-writing redirects chain only when everything is plain", async () => {
	assert.deepEqual(uses(await detectBashFileToolUses("cd sub && cat file")), ["read:cat"]);
	assert.deepEqual(uses(await detectBashFileToolUses("echo ---; grep foo file")), ["grep:grep"]);
	assert.deepEqual(uses(await detectBashFileToolUses("DIR=x; cat file")), ["read:cat"]);
	assert.deepEqual(uses(await detectBashFileToolUses("cat file 2>/dev/null")), ["read:cat"]);
	assert.deepEqual(uses(await detectBashFileToolUses("cat file > /dev/null")), ["read:cat"]);
	assert.deepEqual(uses(await detectBashFileToolUses("cat file 2>&1")), ["read:cat"]);
	assert.deepEqual(uses(await detectBashFileToolUses("cat file >&1")), ["read:cat"]);
	assert.deepEqual(uses(await detectBashFileToolUses("cat file >&-")), ["read:cat"]);
	assert.deepEqual(uses(await detectBashFileToolUses("cd sub && cat a && grep foo b")), ["read:cat", "grep:grep"]);
	assert.deepEqual(await detectBashFileToolUses("cd sub && cargo test && cat file"), []);
	assert.deepEqual(await detectBashFileToolUses("cat file > out"), []);
	assert.deepEqual(await detectBashFileToolUses("cat file >> out"), []);
	assert.deepEqual(await detectBashFileToolUses("cat file >& out"), []);
	assert.deepEqual(await detectBashFileToolUses("cat file &> out"), []);
	assert.deepEqual(await detectBashFileToolUses("cat file > ./dev/null"), []);
	assert.deepEqual(await detectBashFileToolUses("cat file > /tmp/dev/null"), []);
	assert.deepEqual(await detectBashFileToolUses("cat file 2> err"), []);
	assert.deepEqual(await detectBashFileToolUses("echo hi > out"), []);
});

test("complex shell, substitutions, heredocs, blocks, and unknown flags are rejected", async () => {
	const commands = [
		"cat $(echo file)",
		"cat `echo file`",
		"cat <(echo file)",
		"cat <<EOF\nhello\nEOF",
		"cat <<< hello",
		"(cat file)",
		"if true; then cat file; fi",
		"while read line; do cat \"$line\"; done",
		"f() { cat file; }",
		"cat -A file",
		"cat -5 file",
		'cat "-A" file',
		"head -c 10 file",
		"sed -i 's/a/b/' file",
		"sed -n 's/a/b/p' file",
		"grep -v foo file",
		'grep "-v" foo file',
		'rg "-q" foo',
		"rg --files",
		"cat file 2>&1 | head",
		"cat \"unterminated",
	];
	for (const command of commands) {
		assert.deepEqual(await detectBashFileToolUses(command), [], command);
	}
	assert.deepEqual(await detectBashFileToolUses("   "), []);
});

test("notes filter by active tool, dedupe, and use maki's concise wording", () => {
	const uses: FileToolUse[] = [
		READ,
		{ tool: "grep", command: "grep" },
		READ,
	];
	assert.equal(
		formatFileToolNote(uses, ["read", "grep"]),
		"[Use dedicated tools for files, not bash: the read tool instead of cat, the grep tool instead of grep. The command still ran.]",
	);
	assert.equal(
		formatFileToolNote(uses, ["read"]),
		"[Use dedicated tools for files, not bash: the read tool instead of cat. The command still ran.]",
	);
	assert.equal(
		formatFileToolNote(uses, ["grep"]),
		"[Use dedicated tools for files, not bash: the grep tool instead of grep. The command still ran.]",
	);
	assert.equal(formatFileToolNote([GREP], ["bash", "read"]), undefined);
});

test("bashFileToolNote handles active-tool filtering for real parsed commands", async () => {
	assert.equal(await bashFileToolNote("cat file", ["bash"]), undefined);
	assert.equal(await bashFileToolNote("cat file", ["bash", "read"]), formatFileToolNote([READ], ["read"]));
	assert.equal(await bashFileToolNote("grep foo file", ["bash", "read"]), undefined);
	assert.equal(await bashFileToolNote("grep foo file", ["bash", "grep"]), formatFileToolNote([GREP], ["grep"]));
});

function fakeExtension() {
	const tools = new Map<string, Record<string, unknown>>();
	const handlers = new Map<string, (event: Record<string, unknown>, ctx: unknown) => Promise<unknown>>();
	let activeTools: string[] = ["bash", "read", "grep"];
	let settings: Record<string, unknown> = {};
	const pi = {
		registerTool(tool: Record<string, unknown> & { name: string }) {
			tools.set(tool.name, tool);
		},
		on(event: string, handler: (event: Record<string, unknown>, ctx: unknown) => Promise<unknown>) {
			handlers.set(event, handler);
		},
		getActiveTools() {
			return [...activeTools];
		},
		getSettings() {
			return settings;
		},
	} as unknown as ExtensionAPI;
	bashExtension(pi);
	return {
		tool: tools.get("bash") as Record<string, unknown> & {
			execute: (
				id: string,
				params: { command: string },
				signal?: AbortSignal,
				onUpdate?: unknown,
				ctx?: unknown,
			) => Promise<{ content: { type: string; text: string }[]; details?: unknown }>;
		},
		handler: handlers.get("tool_result")!,
		setActiveTools(next: string[]) {
			activeTools = next;
		},
		setSettings(next: Record<string, unknown>) {
			settings = next;
		},
	};
}

function resultEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		type: "tool_result",
		toolName: "bash",
		toolCallId: "call-1",
		input: { command: "cat notes.txt" },
		content: [{ type: "text", text: "file contents\n" }],
		details: { truncation: { truncated: true, totalLines: 10, outputLines: 5 } },
		structuredContent: { output: "file contents\n", truncated: false, exit_code: 0, wall_time_seconds: 0.1 },
		isError: false,
		...overrides,
	};
}

test("the override keeps the built-in execution details and carries prompt metadata explicitly", async () => {
	const fake = fakeExtension();
	const tool = fake.tool;
	assert.equal(tool.name, "bash");
	assert.match(String(tool.description), /Output is truncated to last 2000 lines or 50KB/);
	assert.equal(tool.promptSnippet, "Run git, build, test, process, and file-management commands");
	assert.doesNotMatch(String(tool.promptSnippet), /\b(ls|grep|find)\b/i);
	const guidelines = tool.promptGuidelines as string[];
	assert.ok(guidelines.some((line) => line.includes("PI_* environment variables")));
	assert.ok(guidelines.some((line) => line.includes("dedicated file tools when active")));
	assert.doesNotMatch(guidelines.join("\n"), /\b(ls|find)\b/i);
	assert.equal(typeof tool.outputSchema, "object");
	assert.equal(typeof tool.parameters, "object");
	assert.ok(tool.execute);

	const ctx = {
		cwd: process.cwd(),
		model: undefined,
		sessionManager: { getSessionId: () => "test", getSessionFile: () => undefined },
	};
	const result = await tool.execute("call-1", { command: "printf smoke" }, undefined, undefined, ctx);
	assert.match(result.content[0]?.text ?? "", /smoke/);

	fake.setSettings({ shellCommandPrefix: "export SMOKE_PREFIX=yes" });
	const prefixed = await tool.execute(
		"call-2",
		{ command: 'printf "%s" "$SMOKE_PREFIX"' },
		undefined,
		undefined,
		ctx,
	);
	assert.equal(prefixed.content[0]?.text, "yes");
});

test("tool_result prepends a note and preserves details, structuredContent, and isError", async () => {
	const fake = fakeExtension();
	const event = resultEvent();
	const rewritten = (await fake.handler(event, {})) as {
		content: { type: string; text: string }[];
		details: unknown;
		structuredContent: unknown;
		isError: unknown;
	};
	assert.ok(rewritten);
	assert.equal(
		rewritten.content[0]?.text,
		"[Use dedicated tools for files, not bash: the read tool instead of cat. The command still ran.]\nfile contents\n",
	);
	assert.equal(rewritten.details, event.details);
	assert.equal(rewritten.structuredContent, event.structuredContent);
	assert.equal(rewritten.isError, false);

	const failedEvent = resultEvent({ isError: true, content: [{ type: "text", text: "No such file" }] });
	const failed = (await fake.handler(failedEvent, {})) as typeof rewritten;
	assert.equal(failed.isError, true);
	assert.match(failed.content[0]?.text ?? "", /\[Use dedicated tools for files, not bash: the read tool instead of cat\.[^\n]*\]\nNo such file/);
	assert.equal(failed.structuredContent, failedEvent.structuredContent);
});

test("tool_result skips nested, non-bash, inactive, complex, and non-text calls", async () => {
	const fake = fakeExtension();
	assert.equal(await fake.handler(resultEvent({ parentToolCallId: "codemode-call" }), {}), undefined);
	assert.equal(await fake.handler(resultEvent({ toolName: "read" }), {}), undefined);
	assert.equal(await fake.handler(resultEvent({ input: { command: "cat $(echo x)" } }), {}), undefined);
	assert.equal(await fake.handler(resultEvent({ content: [{ type: "image", data: "", mimeType: "image/png" }] }), {}), undefined);

	fake.setActiveTools(["bash"]);
	assert.equal(await fake.handler(resultEvent(), {}), undefined);
	fake.setActiveTools(["bash", "read"]);
	assert.ok(await fake.handler(resultEvent(), {}));
	fake.setActiveTools(["bash", "grep"]);
	assert.equal(await fake.handler(resultEvent({ input: { command: "cat file" } }), {}), undefined);
	assert.ok(await fake.handler(resultEvent({ input: { command: "grep foo file" } }), {}));
	fake.setActiveTools(["bash", "grep", "read"]);
	assert.ok(await fake.handler(resultEvent({ input: { command: "grep foo file" } }), {}));
});
