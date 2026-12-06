import assert from "node:assert/strict";
import test from "node:test";

import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import notifyExtension, {
	assistantText,
	oscSequence,
	sanitize,
	singleLine,
	stripMarkdown,
	truncate,
	userText,
} from "../extensions/notify.ts";

function fakePi() {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const pi = {
		on: (event: string, handler: (value: unknown, ctx: unknown) => unknown) => {
			handlers.set(event, handler);
		},
	} as unknown as ExtensionAPI;
	notifyExtension(pi);
	return handlers;
}

function assistant(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "All set." }],
		api: "openai",
		provider: "test",
		model: "test",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
		...overrides,
	} as AssistantMessage;
}

function context(mode: string, branch: unknown[], name?: string) {
	return {
		mode,
		cwd: "/repo/project",
		sessionManager: {
			getBranch: () => branch,
			getSessionName: () => name,
		},
	};
}

function userEntry(text: string, ageMs: number) {
	return {
		type: "message",
		message: { role: "user", content: text },
		timestamp: new Date(Date.now() - ageMs).toISOString(),
	};
}

function capture(): { writes: string[]; restore: () => void } {
	const writes: string[] = [];
	const original = process.stdout.write.bind(process.stdout);
	process.stdout.write = ((chunk: string | Uint8Array) => {
		writes.push(String(chunk));
		return true;
	}) as typeof process.stdout.write;
	return { writes, restore: () => (process.stdout.write = original) };
}

test("control bytes and semicolons cannot break the OSC payload", () => {
	assert.equal(sanitize("a\x1bb\x07c\nd"), "a b c d");
	assert.equal(sanitize("title;body;more"), "title,body,more");
	assert.equal(sanitize("  padded   text  "), "padded text");
});

test("the sequence is exactly one OSC 777 record with sanitized fields", () => {
	const sequence = oscSequence("pi; main", "done\x1b]0;evil\x07");
	assert.equal(sequence, "\x1b]777;notify;pi, main;done ]0,evil\x07");
	// Exactly two BEL/ESC: the opener and the terminator.
	assert.equal(sequence.split("\x07").length - 1, 1);
	assert.equal(sequence.split("\x1b").length - 1, 1);
});

test("truncation breaks on a word when it can, and always fits", () => {
	assert.equal(truncate("short", 10), "short");
	const long = truncate("the quick brown fox jumps over the lazy dog", 20);
	assert.ok(long.length <= 20);
	assert.ok(long.endsWith("…"));
	assert.equal(truncate("a".repeat(50), 10), `${"a".repeat(9)}…`);
});

test("a one-line summary drops Markdown structure", () => {
	assert.equal(stripMarkdown("## Heading\n\n**bold** and `code`\n"), "Heading bold and code");
	assert.equal(stripMarkdown("```ts\nconst a = 1;\n```\ndone"), "const a = 1; done");
});

test("prompt text keeps images visible as a placeholder", () => {
	assert.equal(userText("hello"), "hello");
	assert.equal(
		userText([
			{ type: "text", text: "look" },
			{ type: "image", data: "…", mimeType: "image/png" },
		]),
		"look (image)",
	);
});

test("the final response is reported unless the run failed", () => {
	assert.equal(assistantText(assistant()), "All set.");
	assert.equal(assistantText(assistant({ stopReason: "error" })), undefined);
	assert.equal(assistantText(assistant({ content: [] })), undefined);
	assert.equal(assistantText(undefined), undefined);
});

test("no sequence is written outside TUI mode", () => {
	const handlers = fakePi();
	const write = capture();
	try {
		handlers.get("agent_settled")?.({ aborted: false }, context("json", [userEntry("go", 60_000), { type: "message", message: assistant() }]));
		assert.deepEqual(write.writes, []);
	} finally {
		write.restore();
	}
});

test("an aborted run or a short run stays quiet", () => {
	const handlers = fakePi();
	const write = capture();
	try {
		handlers.get("agent_settled")?.({ aborted: true }, context("tui", [userEntry("go", 60_000)]));
		handlers.get("agent_settled")?.({ aborted: false }, context("tui", [userEntry("go", 500)]));
		assert.deepEqual(write.writes, []);
	} finally {
		write.restore();
	}
});

test("a settled TUI run notifies with the session name and the conclusion", () => {
	const handlers = fakePi();
	const write = capture();
	try {
		handlers.get("agent_settled")?.(
			{ aborted: false },
			context("tui", [userEntry("go", 60_000), { type: "message", message: assistant() }], "pi-pkg"),
		);
		assert.equal(write.writes.length, 1);
		assert.match(write.writes[0] ?? "", /^\x1b\]777;notify;pi-pkg;All set\.\x07$/);
	} finally {
		write.restore();
	}
});

test("a provider error survives into the body", () => {
	const handlers = fakePi();
	const write = capture();
	try {
		handlers.get("agent_settled")?.(
			{ aborted: false },
			context("tui", [
				userEntry("go", 60_000),
				{ type: "message", message: assistant({ stopReason: "error", errorMessage: "rate limited" }) },
			]),
		);
		assert.match(write.writes[0] ?? "", /;error: rate limited\x07$/);
	} finally {
		write.restore();
	}
});
