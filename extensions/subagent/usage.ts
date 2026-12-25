/**
 * Subagent — child usage accounting.
 *
 * Usage is grouped per provider/model/task so the parent can call
 * `pi.appendUsage` once per group. Replayed history from a resumed child is
 * filtered by timestamp so old turns are never counted twice.
 */

import type { Message, Usage } from "@earendil-works/pi-ai";

export interface TaskUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	contextTokens: number;
	turns: number;
}

export interface UsageGroup {
	provider: string;
	model: string;
	usage: Usage;
	turns: number;
}

export interface UsageRecord {
	kind: string;
	provider: string;
	model: string;
	usage: Usage;
	note?: string;
}

export function emptyTaskUsage(): TaskUsage {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 };
}

function emptyUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function addToUsage(target: Usage, usage: Usage): void {
	target.input += usage.input ?? 0;
	target.output += usage.output ?? 0;
	target.cacheRead += usage.cacheRead ?? 0;
	target.cacheWrite += usage.cacheWrite ?? 0;
	target.totalTokens += usage.totalTokens ?? usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
	target.cost.input += usage.cost?.input ?? 0;
	target.cost.output += usage.cost?.output ?? 0;
	target.cost.cacheRead += usage.cost?.cacheRead ?? 0;
	target.cost.cacheWrite += usage.cost?.cacheWrite ?? 0;
	target.cost.total += usage.cost?.total ?? 0;
}

/**
 * A replayed message from an earlier child run has a timestamp before the
 * current spawn. Messages without a timestamp are kept (fresh events always
 * carry one in practice).
 */
export function isNewMessage(message: { timestamp?: unknown }, since?: number): boolean {
	if (since === undefined) return true;
	if (typeof message.timestamp !== "number") return true;
	return message.timestamp >= since;
}

export function filterNewMessages<T extends { timestamp?: unknown }>(messages: T[], since?: number): T[] {
	if (since === undefined) return messages;
	return messages.filter((message) => isNewMessage(message, since));
}

/** Group assistant-message usage by provider/model, newest-only if `since` is set. */
export function usageGroups(messages: Message[], since?: number): UsageGroup[] {
	const groups = new Map<string, UsageGroup>();
	for (const message of messages) {
		if (message.role !== "assistant") continue;
		if (!isNewMessage(message, since)) continue;
		const assistant = message;
		const usage = assistant.usage;
		if (!usage) continue;
		const provider = assistant.provider ?? "unknown";
		const model = assistant.model ?? "unknown";
		const key = `${provider}/${model}`;
		let group = groups.get(key);
		if (!group) {
			group = { provider, model, usage: emptyUsage(), turns: 0 };
			groups.set(key, group);
		}
		addToUsage(group.usage, usage);
		group.turns++;
	}
	return Array.from(groups.values());
}

/** Per-task totals for tool details and the UI. */
export function taskUsageFromMessages(messages: Message[], since?: number): TaskUsage {
	const total = emptyTaskUsage();
	let contextTokens = 0;
	for (const message of messages) {
		if (message.role !== "assistant") continue;
		if (!isNewMessage(message, since)) continue;
		const usage = message.usage;
		if (!usage) continue;
		total.input += usage.input ?? 0;
		total.output += usage.output ?? 0;
		total.cacheRead += usage.cacheRead ?? 0;
		total.cacheWrite += usage.cacheWrite ?? 0;
		total.cost += usage.cost?.total ?? 0;
		total.turns++;
		contextTokens = usage.totalTokens ?? 0;
	}
	total.contextTokens = contextTokens;
	return total;
}

export interface UsageAppender {
	appendUsage(record: UsageRecord): void;
}

export interface UsageResultLike {
	agent: string;
	messages: Message[];
	startedAt?: number;
}

/** Append one record per provider/model for a completed task. */
export function recordResultUsage(api: UsageAppender, result: UsageResultLike): void {
	for (const record of usageRecords(usageGroups(result.messages, result.startedAt), result.agent)) {
		api.appendUsage(record);
	}
}

export function usageRecords(groups: UsageGroup[], note: string, kind = "subagent"): UsageRecord[] {
	return groups.map((group) => ({
		kind,
		provider: group.provider,
		model: group.model,
		usage: group.usage,
		note,
	}));
}
