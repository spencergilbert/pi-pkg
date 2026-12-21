import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import compactionExtension, {
	assertSummaryRequest,
	buildCompactionStats,
	buildSummaryInstruction,
	buildSummaryRequest,
	chatCompletionsUrl,
	computeFileLists,
	createSummaryStreamState,
	extractSummaryResult,
	feedSseLine,
	formatCompactionStats,
	formatFileOperations,
	guardRecordedRequest,
	isSummarizerPayload,
	isTargetModel,
	rawUsageToUsage,
	summaryTokenCap,
	STATS_ENTRY_TYPE,
} from "../extensions/compaction.ts";

const LEMONADE_MODEL = {
	provider: "lemonade",
	id: "qwen4-35b-a3b",
	api: "openai-completions",
	baseUrl: "http://127.0.0.1:1/v1",
	maxTokens: 16384,
	contextWindow: 1_048_576,
};

function recordedBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		model: "qwen4-35b-a3b",
		messages: [
			{ role: "system", content: "You are Pi." },
			{ role: "user", content: "hello" },
		],
		tools: [{ type: "function", function: { name: "read", description: "read a file", parameters: {} } }],
		tool_choice: "auto",
		stream: false,
		stream_options: { include_usage: true },
		max_completion_tokens: 16384,
		reasoning_effort: "high",
		chat_template_kwargs: { enable_thinking: true, preserve_thinking: true },
		...overrides,
	};
}

function branch(): { id: string; type: string }[] {
	return [
		{ id: "u1", type: "message" },
		{ id: "leaf-1", type: "message" },
		{ id: "a1", type: "message" },
	];
}

function compactEvent(
	overrides: Partial<{
		reason: "manual" | "threshold" | "overflow";
		customInstructions: string;
		isSplitTurn: boolean;
		firstKeptEntryId: string;
		tokensBefore: number;
		signal: AbortSignal;
		branchEntries: { id: string; type: string }[];
	}> = {},
) {
	return {
		type: "session_before_compact" as const,
		reason: overrides.reason ?? ("manual" as const),
		willRetry: false,
		customInstructions: overrides.customInstructions,
		signal: overrides.signal ?? new AbortController().signal,
		branchEntries: overrides.branchEntries ?? branch(),
		preparation: {
			firstKeptEntryId: overrides.firstKeptEntryId ?? "a1",
			messagesToSummarize: [],
			turnPrefixMessages: [],
			isSplitTurn: overrides.isSplitTurn ?? false,
			tokensBefore: overrides.tokensBefore ?? 50000,
			fileOps: {
				read: new Set(["read.txt"]),
				written: new Set(["new.txt"]),
				edited: new Set(["read.txt", "edit.txt"]),
			},
			settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
		},
	};
}

function fakePi() {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const entries: { type: string; data: unknown }[] = [];
	const pi = {
		on: (event: string, handler: (value: unknown, ctx: unknown) => unknown) => {
			handlers.set(event, handler);
		},
		appendEntry: (type: string, data: unknown) => {
			entries.push({ type, data });
		},
	} as unknown as ExtensionAPI;
	compactionExtension(pi);
	return {
		handlers,
		entries,
		async call(event: string, payload: unknown, ctx: unknown) {
			return await handlers.get(event)?.(payload, ctx);
		},
	};
}

function fakeContext(
	overrides: {
		mode?: string;
		sessionId?: string;
		model?: typeof LEMONADE_MODEL | Record<string, unknown> | undefined;
		leafId?: string | null;
		authBaseUrl?: string;
	} = {},
) {
	const notifications: { message: string; type: string | undefined }[] = [];
	const ctx = {
		mode: overrides.mode ?? "tui",
		hasUI: true,
		model: overrides.model === undefined ? LEMONADE_MODEL : overrides.model,
		ui: {
			notify: (message: string, type?: string) => {
				notifications.push({ message, type });
			},
		},
		sessionManager: {
			getSessionId: () => overrides.sessionId ?? "session-1",
			getLeafId: () => (overrides.leafId === undefined ? "leaf-1" : overrides.leafId),
		},
		modelRegistry: {
			getApiKeyAndHeaders: async () => ({
				ok: true as const,
				apiKey: "test-key",
				baseUrl: overrides.authBaseUrl ?? "http://127.0.0.1:1/v1",
				headers: {},
			}),
		},
	} as unknown as ExtensionContext;
	return { ctx, notifications };
}

async function startServer(
	handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
	const server = http.createServer((req, res) => {
		let body = "";
		req.setEncoding("utf8");
		req.on("data", (chunk: string) => (body += chunk));
		req.on("end", () => handler(req, res, body));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as AddressInfo).port;
	return {
		url: `http://127.0.0.1:${port}/v1`,
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections?.();
				server.close(() => resolve());
			}),
	};
}

test("request builder keeps the recorded prefix byte-identical and adds one message", () => {
	const original = recordedBody();
	const before = JSON.stringify(original);
	const next = buildSummaryRequest(original, "Summarize this.", 4096);
	assert.equal(JSON.stringify(original), before, "recorded body is not mutated");
	assert.equal(next.stream, true);
	assert.equal("cache_capture" in next, false);
	assert.equal(next.max_completion_tokens, 4096);
	assert.deepEqual(next.messages, [
		...(original.messages as unknown[]),
		{ role: "user", content: "Summarize this." },
	]);
	for (const key of ["model", "tools", "tool_choice", "reasoning_effort", "chat_template_kwargs"]) {
		assert.deepEqual(next[key], original[key], `${key} unchanged`);
	}
});

test("request builder changes max_tokens when that is the recorded output field", () => {
	const original = recordedBody({ max_tokens: 8192 });
	delete original.max_completion_tokens;
	const next = buildSummaryRequest(original, "Summarize this.", 2048);
	assert.equal(next.max_tokens, 2048);
	assert.equal("max_completion_tokens" in next, false);
});

test("request assertion rejects changed prompt fields and extra messages", () => {
	const original = recordedBody();
	const next = buildSummaryRequest(original, "Summarize this.", 4096);
	assert.doesNotThrow(() => assertSummaryRequest(original, next, "Summarize this.", "max_completion_tokens"));
	const changedModel = { ...next, model: "other" };
	assert.throws(
		() => assertSummaryRequest(original, changedModel, "Summarize this.", "max_completion_tokens"),
		/prompt field changed: model/,
	);
	const changedMessages = {
		...next,
		messages: [{ role: "system", content: "changed" }, ...(next.messages as unknown[])],
	};
	assert.throws(
		() => assertSummaryRequest(original, changedMessages, "Summarize this.", "max_completion_tokens"),
		/appended message/,
	);
	assert.throws(
		() => assertSummaryRequest(original, { ...next, cache_capture: false }, "Summarize this.", "max_completion_tokens"),
		/unexpected added field: cache_capture/,
	);
	assert.throws(() => buildSummaryRequest({}, "x"), /no messages/);
	assert.throws(() => buildSummaryRequest(original, "   "), /instruction is empty/);
});

test("summarizer requests are skipped, including branch-summary shaped payloads", () => {
	assert.equal(
		isSummarizerPayload({
			messages: [{ role: "system", content: "You are a context summarization assistant." }, { role: "user", content: "x" }],
		}),
		true,
	);
	assert.equal(isSummarizerPayload({ messages: [{ role: "user", content: "<conversation>\nhi\n</conversation>" }] }), true);
	assert.equal(isSummarizerPayload(recordedBody()), false);
	assert.equal(isSummarizerPayload({ messages: [{ role: "user", content: "<conversation> just talking" }, { role: "assistant", content: "ok" }] }), false);
});

test("guards step aside for every unsafe condition", () => {
	const base = {
		reason: "manual" as const,
		model: LEMONADE_MODEL,
		recorded: { leafId: "leaf-1", provider: "lemonade", modelId: "qwen4-35b-a3b" },
		branchEntries: branch(),
		firstKeptEntryId: "a1",
	};
	assert.equal(guardRecordedRequest(base), undefined);
	assert.equal(guardRecordedRequest({ ...base, reason: "overflow" }), "overflow");
	assert.equal(guardRecordedRequest({ ...base, model: { ...LEMONADE_MODEL, provider: "other" } }), "not-target-provider");
	assert.equal(guardRecordedRequest({ ...base, recorded: undefined }), "no-recording");
	assert.equal(guardRecordedRequest({ ...base, recorded: { ...base.recorded, modelId: "other" } }), "model-changed");
	assert.equal(
		guardRecordedRequest({ ...base, recorded: { ...base.recorded, leafId: "gone" } }),
		"branch-changed",
	);
	assert.equal(
		guardRecordedRequest({
			...base,
			branchEntries: [...branch(), { id: "later", type: "message" }, { id: "a2", type: "message" }],
			firstKeptEntryId: "a2",
		}),
		"context-changed",
	);
	assert.equal(
		guardRecordedRequest({
			...base,
			branchEntries: [...branch(), { id: "edit", type: "context_edit" }],
		}),
		"context-changed",
	);
});

test("summarizer prompt includes split-turn guidance and compact focus", () => {
	const split = buildSummaryInstruction("keep the API details", true);
	assert.match(split, /## Goal/);
	assert.match(split, /partway through an ongoing turn/);
	assert.match(split, /Additional focus: keep the API details/);
	assert.doesNotMatch(buildSummaryInstruction(), /Additional focus:/);
});

test("stream parser accepts a stop summary and maps Lemonade timings", () => {
	const state = createSummaryStreamState();
	for (const line of [
		`data: ${JSON.stringify({ choices: [{ delta: { content: "## Goal\n" } }] })}`,
		`data: ${JSON.stringify({ choices: [{ delta: { content: "Ship the thing." }, finish_reason: "stop" }] })}`,
		`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 1000, completion_tokens: 12 }, timings: { cache_n: 980, prompt_n: 20 } })}`,
		"data: [DONE]",
	]) {
		feedSseLine(state, line);
	}
	const result = extractSummaryResult(state);
	assert.equal(result.ok, true);
	if (!result.ok) return;
	assert.equal(result.text, "## Goal\nShip the thing.");
	assert.equal(result.timings?.cache_n, 980);
	assert.equal(result.usage?.cacheRead, 980);
	assert.equal(result.usage?.input, 20);
	assert.equal(result.usage?.output, 12);
	assert.equal(result.usage?.totalTokens, 1012);
});

test("stream parser falls back on length, tool calls, errors, and empty text", () => {
	const cases: [string[], string][] = [
		[
			[
				`data: ${JSON.stringify({ choices: [{ delta: { content: "partial" }, finish_reason: "length" }] })}`,
			],
			"finish: length",
		],
		[
			[
				`data: ${JSON.stringify({ choices: [{ delta: { content: "## Goal", tool_calls: [{ index: 0 }] }, finish_reason: "stop" }] })}`,
			],
			"tool-call",
		],
		[["data: {not json"], "stream: invalid JSON chunk"],
		[
			[`data: ${JSON.stringify({ choices: [{ delta: { content: "   " }, finish_reason: "stop" }] })}`],
			"empty-summary",
		],
		[["data: [DONE]"], "no-finish"],
	];
	for (const [lines, reason] of cases) {
		const state = createSummaryStreamState();
		for (const line of lines) feedSseLine(state, line);
		const result = extractSummaryResult(state);
		assert.equal(result.ok, false);
		if (!result.ok) assert.equal(result.reason, reason);
	}
});

test("cache and output accounting handle usage details without Lemonade timings", () => {
	const usage = rawUsageToUsage(
		{
			prompt_tokens: 200,
			completion_tokens: 30,
			prompt_tokens_details: { cached_tokens: 150, cache_write_tokens: 10 },
			completion_tokens_details: { reasoning_tokens: 5 },
		},
		null,
	);
	assert.deepEqual(usage, {
		input: 40,
		output: 30,
		cacheRead: 150,
		cacheWrite: 10,
		reasoning: 5,
		totalTokens: 230,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	});
});

test("file lists exclude modified files from read-only and format as Pi suffixes", () => {
	const lists = computeFileLists({
		read: new Set(["b.ts", "a.ts", "changed.ts"]),
		written: new Set(["new.ts"]),
		edited: new Set(["changed.ts"]),
	});
	assert.deepEqual(lists, {
		readFiles: ["a.ts", "b.ts"],
		modifiedFiles: ["changed.ts", "new.ts"],
	});
	assert.equal(
		formatFileOperations(lists.readFiles, lists.modifiedFiles),
		"\n\n<read-files>\na.ts\nb.ts\n</read-files>\n\n<modified-files>\nchanged.ts\nnew.ts\n</modified-files>",
	);
	assert.equal(formatFileOperations([], []), "");
});

test("token cap clamps to the context window and builder URL is joined safely", () => {
	assert.equal(summaryTokenCap({ maxTokens: 16384, contextWindow: 1_048_576 }, 1000), 16384);
	assert.equal(summaryTokenCap({ maxTokens: 16384, contextWindow: 5000 }, 3000), 976);
	assert.equal(summaryTokenCap({ maxTokens: 16384, contextWindow: 5000 }, 4500), null);
	assert.equal(isTargetModel(LEMONADE_MODEL), true);
	assert.equal(isTargetModel({ provider: "opencode-go", api: "openai-completions" }), true);
	assert.equal(isTargetModel({ provider: "opencode", api: "openai-completions" }), false);
	assert.equal(isTargetModel({ provider: "lemonade", api: "openai-responses" }), false);
	assert.equal(isTargetModel({ provider: "deepseek", api: "openai-completions" }), false);
	assert.equal(chatCompletionsUrl("http://host/v1/"), "http://host/v1/chat/completions");
	assert.equal(chatCompletionsUrl("http://host/v1/chat/completions"), "http://host/v1/chat/completions");
});

test("stats include cache ratio, fallback reason, and Lemonade timings", () => {
	const stats = buildCompactionStats({
		startedAt: 1000,
		now: 2500,
		outcome: "ok",
		reason: "threshold",
		provider: "lemonade",
		model: "qwen4-35b-a3b",
		tokensBefore: 250000,
		fromExtension: true,
		usage: {
			input: 100,
			output: 50,
			cacheRead: 249900,
			cacheWrite: 0,
			totalTokens: 250050,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timings: { cache_n: 249900, prompt_n: 100 },
	});
	assert.equal(stats.durationMs, 1500);
	assert.equal(stats.usage?.cacheHitRatio, 249900 / 250000);
	assert.equal(stats.timings?.cacheN, 249900);
	const text = formatCompactionStats(stats);
	assert.match(text, /Compaction 1\.5s/);
	assert.match(text, /cache_n=249900 prompt_n=100/);
	assert.match(text, /250k before/);

	const fallback = buildCompactionStats({
		startedAt: 0,
		now: 100,
		outcome: "ok",
		reason: "manual",
		provider: "opencode",
		model: "model",
		tokensBefore: 1000,
		fromExtension: false,
		fallbackReason: "not-target-provider",
	});
	assert.match(formatCompactionStats(fallback), /fallback: not-target-provider/);
});

test("Lemonade compaction takes over with an asserted request and returns the Pi result", async () => {
	const server = await startServer((_req, res, body) => {
		const parsed = JSON.parse(body) as Record<string, unknown>;
		assert.equal(parsed.stream, true);
		assert.equal("cache_capture" in parsed, false);
		assert.equal((parsed.messages as unknown[]).length, 3);
		assert.deepEqual((parsed.messages as { role: string; content: string }[])[2], {
			role: "user",
			content: buildSummaryInstruction(),
		});
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "## Goal\nShip it." } }] })}\n\n`);
		res.write(
			`data: ${JSON.stringify({
				choices: [{ delta: {}, finish_reason: "stop" }],
				usage: { prompt_tokens: 1000, completion_tokens: 15 },
				timings: { cache_n: 980, prompt_n: 20 },
			})}\n\n`,
		);
		res.end("data: [DONE]\n\n");
	});
	try {
		const { call, entries } = fakePi();
		const { ctx } = fakeContext({ authBaseUrl: server.url });
		await call("before_provider_request", { type: "before_provider_request", payload: recordedBody() }, ctx);
		const result = (await call("session_before_compact", compactEvent(), ctx)) as {
			compaction?: { summary: string; firstKeptEntryId: string; tokensBefore: number; details?: unknown };
		};
		assert.ok(result.compaction);
		assert.match(result.compaction.summary, /## Goal\nShip it\./);
		assert.match(result.compaction.summary, /<modified-files>/);
		assert.equal(result.compaction.firstKeptEntryId, "a1");
		assert.equal(result.compaction.tokensBefore, 50000);
		assert.deepEqual(result.compaction.details, {
			readFiles: [],
			modifiedFiles: ["edit.txt", "new.txt", "read.txt"],
		});

		await call(
			"session_compact",
			{
				type: "session_compact",
				compactionEntry: {
					type: "compaction",
					id: "c1",
					parentId: null,
					timestamp: new Date().toISOString(),
					summary: result.compaction.summary,
					firstKeptEntryId: "a1",
					tokensBefore: 50000,
					usage: { input: 20, output: 15, cacheRead: 980, cacheWrite: 0, totalTokens: 1015, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				},
				fromExtension: true,
				reason: "manual",
				willRetry: false,
			},
			ctx,
		);
		assert.equal(entries.length, 1);
		assert.equal(entries[0]?.type, STATS_ENTRY_TYPE);
		const stats = entries[0]?.data as { fromExtension: boolean; timings?: { cacheN: number; promptN: number } };
		assert.equal(stats.fromExtension, true);
		assert.deepEqual(stats.timings, { cacheN: 980, promptN: 20 });

		const second = await call("session_before_compact", compactEvent(), ctx);
		assert.equal(second, undefined, "recording is consumed after compaction");
	} finally {
		await server.close();
	}
});

test("pre-aborted compaction cancels cleanly", async () => {
	const { call } = fakePi();
	const { ctx } = fakeContext();
	await call("before_provider_request", { type: "before_provider_request", payload: recordedBody() }, ctx);
	const result = await call(
		"session_before_compact",
		compactEvent({ signal: AbortSignal.abort() }),
		ctx,
	);
	assert.deepEqual(result, { cancel: true });
});

test("non-target and failed compactions are still measured with fallback reasons", async () => {
	const { call, entries } = fakePi();
	const { ctx } = fakeContext({
		model: { provider: "deepseek", id: "model", api: "openai-completions", baseUrl: "http://unused", maxTokens: 4096, contextWindow: 100000 },
	});
	const before = await call("session_before_compact", compactEvent({ tokensBefore: 60000 }), ctx);
	assert.equal(before, undefined);
	await call(
		"session_compact",
		{
			type: "session_compact",
			compactionEntry: {
				type: "compaction",
				id: "c1",
				parentId: null,
				timestamp: new Date().toISOString(),
				summary: "default",
				firstKeptEntryId: "a1",
				tokensBefore: 60000,
				usage: { input: 1000, output: 100, cacheRead: 9000, cacheWrite: 0, totalTokens: 10100, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			},
			fromExtension: false,
			reason: "manual",
			willRetry: false,
		},
		ctx,
	);
	assert.equal(entries.length, 1);
	const stats = entries[0]?.data as {
		fallbackReason?: string;
		usage?: { cacheHitRatio: number; promptTokens: number };
	};
	assert.equal(stats.fallbackReason, "not-target-provider");
	assert.equal(stats.usage?.promptTokens, 10000);
	assert.equal(stats.usage?.cacheHitRatio, 0.9);

	await call(
		"session_compact_failed",
		{
			type: "session_compact_failed",
			reason: "manual",
			aborted: true,
			willRetry: false,
			fromExtension: false,
		},
		ctx,
	);
	assert.equal(entries.length, 2);
	const failed = entries[1]?.data as { outcome: string };
	assert.equal(failed.outcome, "aborted");
});

test("HTTP errors fall back to Pi's default compaction", async () => {
	const server = await startServer((_req, res) => {
		res.writeHead(500, { "Content-Type": "text/plain" });
		res.end("server broke");
	});
	try {
		const { call } = fakePi();
		const { ctx } = fakeContext({ authBaseUrl: server.url });
		await call("before_provider_request", { type: "before_provider_request", payload: recordedBody() }, ctx);
		const result = await call("session_before_compact", compactEvent(), ctx);
		assert.equal(result, undefined);
	} finally {
		await server.close();
	}
});

test("aborting an in-flight compaction cancels and closes the request", async () => {
	let requestClosed = false;
	let requestStarted: () => void;
	const started = new Promise<void>((resolve) => {
		requestStarted = resolve;
	});
	const server = await startServer((req, res) => {
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "## Goal\n" } }] })}\n\n`);
		requestStarted();
		req.on("close", () => {
			requestClosed = true;
			res.destroy();
		});
	});
	try {
		const { call } = fakePi();
		const { ctx } = fakeContext({ authBaseUrl: server.url });
		const controller = new AbortController();
		await call("before_provider_request", { type: "before_provider_request", payload: recordedBody() }, ctx);
		const pending = call("session_before_compact", compactEvent({ signal: controller.signal }), ctx);
		await started;
		controller.abort();
		const result = await pending;
		assert.deepEqual(result, { cancel: true });
		for (let i = 0; i < 50 && !requestClosed; i++) {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		assert.equal(requestClosed, true);
	} finally {
		await server.close();
	}
});
