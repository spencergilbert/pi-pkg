import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import {
	discoverAgents,
	parseAgentFile,
	parseToolList,
} from "../extensions/subagent/agents.ts";
import { resolveChildDispatch } from "../extensions/subagent/runner.ts";

const temporary: string[] = [];

after(() => {
	for (const dir of temporary) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-subagent-agents-"));
	temporary.push(dir);
	return dir;
}

function writeAgent(dir: string, filename: string, frontmatter: string, body = "Prompt body\n"): string {
	mkdirSync(dir, { recursive: true });
	const file = join(dir, filename);
	writeFileSync(file, `---\n${frontmatter}\n---\n\n${body}`);
	return file;
}

test("frontmatter parses string and array tool lists, model, and thinking", () => {
	const stringTools = parseAgentFile(
		"---\nname: one\ndescription: first\ntools: read, grep, index\nmodel: deepseek/deepseek-flash\nthinking: low\n---\n\nBody\n",
		"bundled",
		"/agents/one.md",
	);
	assert.ok(stringTools);
	assert.deepEqual(stringTools.tools, ["read", "grep", "index"]);
	assert.equal(stringTools.model, "deepseek/deepseek-flash");
	assert.equal(stringTools.thinking, "low");
	assert.equal(stringTools.source, "bundled");
	assert.equal(stringTools.systemPrompt.trim(), "Body");

	const arrayTools = parseAgentFile(
		"---\nname: two\ndescription: second\ntools: [read, bash]\n---\n\nBody\n",
		"user",
		"/agents/two.md",
	);
	assert.ok(arrayTools);
	assert.deepEqual(arrayTools.tools, ["read", "bash"]);
	assert.equal(arrayTools.model, undefined);
	assert.equal(arrayTools.thinking, undefined);
});

test("incomplete frontmatter is skipped and invalid thinking is ignored", () => {
	assert.equal(parseAgentFile("---\ndescription: missing name\n---\n", "user", "/x.md"), undefined);
	assert.equal(parseAgentFile("---\nname: missing-description\n---\n", "user", "/x.md"), undefined);

	const agent = parseAgentFile(
		"---\nname: a\ndescription: b\nthinking: turbo\n---\n",
		"user",
		"/x.md",
	);
	assert.ok(agent);
	assert.equal(agent.thinking, undefined);
	assert.equal(parseToolList(123), undefined);
	assert.equal(parseToolList(" , "), undefined);
});

test("malformed YAML in one agent file is skipped without breaking discovery", () => {
	const root = tempDir();
	const bundledDir = join(root, "bundled");
	const userDir = join(root, "user");
	writeAgent(bundledDir, "good.md", "name: explorer\ndescription: good");
	mkdirSync(userDir, { recursive: true });
	writeFileSync(join(userDir, "broken.md"), "---\nname: [unclosed\n---\n\nBroken\n");
	writeAgent(userDir, "personal.md", "name: personal\ndescription: user personal");

	const result = discoverAgents({ cwd: root, scope: "both", bundledDir, userDir, projectTrusted: false });
	assert.deepEqual(result.agents.map((agent) => agent.name).sort(), ["explorer", "personal"]);
});

test("discovery merges bundled, user, and trusted project agents with precedence", () => {
	const root = tempDir();
	const bundledDir = join(root, "bundled");
	const userDir = join(root, "user");
	const projectDir = join(root, ".pi", "agents");
	writeAgent(bundledDir, "explorer.md", "name: explorer\ndescription: bundled explorer\ntools: read");
	writeAgent(bundledDir, "shared.md", "name: shared\ndescription: bundled shared");
	writeAgent(userDir, "shared.md", "name: shared\ndescription: user shared");
	writeAgent(userDir, "personal.md", "name: personal\ndescription: user personal");
	writeAgent(projectDir, "shared.md", "name: shared\ndescription: project shared");
	writeAgent(projectDir, "repo.md", "name: repo\ndescription: project repo");

	const cwd = join(root, "work");
	mkdirSync(cwd, { recursive: true });

	const untrusted = discoverAgents({ cwd, scope: "both", bundledDir, userDir, projectTrusted: false });
	assert.deepEqual(
		untrusted.agents.map((agent) => `${agent.name}:${agent.source}:${agent.description}`).sort(),
		["explorer:bundled:bundled explorer", "personal:user:user personal", "shared:user:user shared"],
	);
	assert.ok(untrusted.projectAgentsDir);

	const trusted = discoverAgents({ cwd, scope: "both", bundledDir, userDir, projectTrusted: true });
	const byName = new Map(trusted.agents.map((agent) => [agent.name, agent]));
	assert.equal(byName.get("shared")?.source, "project");
	assert.equal(byName.get("shared")?.description, "project shared");
	assert.equal(byName.get("repo")?.source, "project");
	assert.equal(byName.get("explorer")?.source, "bundled");
	assert.equal(byName.get("personal")?.source, "user");

	const userOnly = discoverAgents({ cwd, scope: "user", bundledDir, userDir, projectTrusted: true });
	assert.equal(userOnly.agents.some((agent) => agent.source === "project"), false);

	const projectOnly = discoverAgents({ cwd, scope: "project", bundledDir, userDir, projectTrusted: true });
	assert.equal(projectOnly.agents.some((agent) => agent.source === "user"), false);
	assert.equal(projectOnly.agents.some((agent) => agent.source === "bundled"), true);
	assert.equal(projectOnly.agents.some((agent) => agent.source === "project"), true);
});

test("model and thinking inherit from the parent only as intended", () => {
	const base = {
		name: "a",
		description: "b",
		systemPrompt: "",
		source: "user" as const,
		filePath: "/x.md",
	};
	const defaults = { model: "parent/model", thinkingLevel: "medium" as const };

	assert.deepEqual(resolveChildDispatch(base, defaults), { model: "parent/model", thinking: "medium" });
	assert.deepEqual(resolveChildDispatch({ ...base, model: "child/model" }, defaults), {
		model: "child/model",
		thinking: undefined,
	});
	assert.deepEqual(resolveChildDispatch({ ...base, thinking: "low" }, defaults), {
		model: "parent/model",
		thinking: "low",
	});
	assert.deepEqual(resolveChildDispatch({ ...base, model: "child/model", thinking: "low" }, defaults), {
		model: "child/model",
		thinking: "low",
	});
});
