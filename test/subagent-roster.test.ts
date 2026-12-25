import assert from "node:assert/strict";
import test from "node:test";

import type { AgentConfig } from "../extensions/subagent/agents.ts";
import {
	ROSTER_DESCRIPTION_MAX,
	ROSTER_MAX_AGENTS,
	ROSTER_TOTAL_MAX,
	formatRoster,
} from "../extensions/subagent/roster.ts";

function agent(name: string, description: string, source: AgentConfig["source"] = "user"): AgentConfig {
	return { name, description, systemPrompt: "", source, filePath: `/agents/${name}.md` };
}

test("roster lists active agents with short descriptions", () => {
	const text = formatRoster([agent("explorer", "Searches the codebase read-only"), agent("worker", "General work")]);
	assert.equal(text, "- explorer: Searches the codebase read-only\n- worker: General work");
	assert.equal(formatRoster([]), "No subagent agents are available.");
});

test("project agents are hidden from the roster unless the project is trusted", () => {
	const agents = [
		agent("explorer", "bundled", "bundled"),
		agent("repo", "repo-controlled prompt", "project"),
	];
	const untrusted = formatRoster(agents, { trusted: false });
	assert.match(untrusted, /explorer/);
	assert.doesNotMatch(untrusted, /repo/);
	assert.equal(formatRoster([agent("repo", "repo prompt", "project")], { trusted: false }), "No subagent agents are available.");

	const trusted = formatRoster(agents, { trusted: true });
	assert.match(trusted, /- repo: repo-controlled prompt/);
});

test("roster caps agent count, description length, and aggregate size", () => {
	const many = Array.from({ length: ROSTER_MAX_AGENTS + 5 }, (_, index) => agent(`a${index}`, "short"));
	const capped = formatRoster(many);
	assert.ok(capped.includes(`a${ROSTER_MAX_AGENTS - 1}`));
	assert.ok(!capped.includes(`a${ROSTER_MAX_AGENTS}:`));
	assert.match(capped, /\.\.\. \d+ more/);

	const long = formatRoster([agent("long", "x".repeat(500))]);
	const description = long.split(": ")[1] ?? "";
	assert.ok(description.length <= ROSTER_DESCRIPTION_MAX);
	assert.ok(description.endsWith("…"));

	const huge = Array.from({ length: 60 }, (_, index) => agent(`agent-${index}`, "y".repeat(200)));
	const bounded = formatRoster(huge, { maxTotal: ROSTER_TOTAL_MAX });
	assert.ok(bounded.length <= ROSTER_TOTAL_MAX);
	assert.match(bounded, /\.\.\. \d+ more/);
});
