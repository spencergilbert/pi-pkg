import assert from "node:assert/strict";
import test from "node:test";

import type { AssistantMessage, Message, Usage } from "@earendil-works/pi-ai";

import {
	filterNewMessages,
	isNewMessage,
	taskUsageFromMessages,
	usageGroups,
	usageRecords,
} from "../extensions/subagent/usage.ts";

function usage(input: number, output: number, total: number, cost: number): Usage {
	return {
		input,
		output,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: total,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
	};
}

function assistant(
	provider: string,
	model: string,
	timestamp: number,
	tokenUsage: Usage,
	text = "done",
): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-completions",
		provider,
		model,
		usage: tokenUsage,
		stopReason: "stop",
		timestamp,
	};
}

function user(timestamp: number): Message {
	return { role: "user", content: "task", timestamp };
}

test("task usage totals turns, tokens, cost, and last context size", () => {
	const messages: Message[] = [
		user(1),
		assistant("deepseek", "deepseek-flash", 10, usage(100, 20, 120, 0.01)),
		assistant("deepseek", "deepseek-flash", 20, usage(50, 10, 60, 0.005)),
	];
	const total = taskUsageFromMessages(messages);
	assert.deepEqual(total, {
		input: 150,
		output: 30,
		cacheRead: 0,
		cacheWrite: 0,
		cost: 0.015,
		contextTokens: 60,
		turns: 2,
	});
});

test("usage groups by provider and model for one appendUsage record each", () => {
	const messages: Message[] = [
		assistant("deepseek", "deepseek-flash", 10, usage(100, 20, 120, 0.01)),
		assistant("deepseek", "deepseek-flash", 20, usage(50, 10, 60, 0.005)),
		assistant("opencode-go", "kimi", 30, usage(70, 5, 75, 0.02)),
	];
	const groups = usageGroups(messages);
	assert.equal(groups.length, 2);
	const deepseek = groups.find((group) => group.provider === "deepseek");
	const other = groups.find((group) => group.provider === "opencode-go");
	assert.ok(deepseek);
	assert.ok(other);
	assert.equal(deepseek.model, "deepseek-flash");
	assert.equal(deepseek.turns, 2);
	assert.equal(deepseek.usage.input, 150);
	assert.equal(deepseek.usage.output, 30);
	assert.equal(deepseek.usage.totalTokens, 180);
	assert.equal(deepseek.usage.cost.total, 0.015);
	assert.equal(other.turns, 1);
	assert.equal(other.usage.input, 70);

	const records = usageRecords(groups, "explorer");
	assert.deepEqual(
		records.map((record) => [record.kind, record.provider, record.model, record.note]),
		[
			["subagent", "deepseek", "deepseek-flash", "explorer"],
			["subagent", "opencode-go", "kimi", "explorer"],
		],
	);
});

test("resumed runs count only new messages and never replay old usage", () => {
	const spawnStart = 1_000;
	const messages: Message[] = [
		assistant("deepseek", "deepseek-flash", 100, usage(100, 20, 120, 0.01), "old"),
		assistant("deepseek", "deepseek-flash", 200, usage(50, 10, 60, 0.005), "old follow-up"),
		assistant("deepseek", "deepseek-flash", 1_100, usage(80, 15, 95, 0.008), "new"),
	];
	assert.equal(isNewMessage({ timestamp: 999 }, spawnStart), false);
	assert.equal(isNewMessage({ timestamp: 1_000 }, spawnStart), true);
	assert.equal(isNewMessage({}, spawnStart), true);
	assert.equal(isNewMessage({ timestamp: 1 }, undefined), true);
	assert.equal(filterNewMessages(messages, spawnStart).length, 1);

	const groups = usageGroups(messages, spawnStart);
	assert.equal(groups.length, 1);
	assert.equal(groups[0].turns, 1);
	assert.equal(groups[0].usage.input, 80);
	assert.equal(groups[0].usage.output, 15);
	assert.equal(groups[0].usage.cost.total, 0.008);
	assert.equal(groups[0].usage.totalTokens, 95);

	const totals = taskUsageFromMessages(messages, spawnStart);
	assert.equal(totals.turns, 1);
	assert.equal(totals.input, 80);
	assert.equal(totals.cost, 0.008);
});

test("parallel task messages aggregate independently by task messages", () => {
	const first: Message[] = [assistant("deepseek", "deepseek-flash", 10, usage(10, 2, 12, 0.001))];
	const second: Message[] = [assistant("deepseek", "deepseek-flash", 11, usage(20, 3, 23, 0.002))];
	const firstGroups = usageGroups(first);
	const secondGroups = usageGroups(second);
	assert.equal(firstGroups[0].usage.input, 10);
	assert.equal(secondGroups[0].usage.input, 20);
	assert.equal(usageRecords(firstGroups, "one").length, 1);
	assert.equal(usageRecords(secondGroups, "two").length, 1);
});
