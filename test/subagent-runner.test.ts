import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { parseAgentFile } from "../extensions/subagent/agents.ts";
import {
	buildChildArgv,
	childEnv,
	effectiveChildTools,
	isDepthBlocked,
	isMcpReachTool,
	needsNoMcp,
	parseSubagentDepth,
	stripKnownSessionWarning,
	substitutePrevious,
} from "../extensions/subagent/runner.ts";

const repoRoot = join(import.meta.dirname, "..");

function explorer() {
	const file = join(repoRoot, "extensions", "subagent", "agents", "explorer.md");
	const parsed = parseAgentFile(readFileSync(file, "utf-8"), "bundled", file);
	assert.ok(parsed, "explorer.md must parse");
	return parsed;
}

test("bundled explorer is read-only with the explicit cheap model and low thinking", () => {
	const agent = explorer();
	assert.equal(agent.name, "explorer");
	assert.equal(agent.model, "deepseek/deepseek-flash");
	assert.equal(agent.thinking, "low");
	assert.deepEqual(agent.tools, ["read", "grep", "find", "ls", "index"]);
	for (const forbidden of ["bash", "edit", "write", "codemode", "memory", "subagent", "ask_user"]) {
		assert.equal(agent.tools?.includes(forbidden), false);
	}
});

test("effective child tools are capped to the parent's active tools and strip subagent and ask_user", () => {
	const agent = explorer();
	const fullParent = ["read", "bash", "edit", "write", "grep", "find", "ls", "index", "subagent", "ask_user"];
	assert.deepEqual(effectiveChildTools(agent.tools, fullParent), {
		requested: ["read", "grep", "find", "ls", "index"],
		effective: ["read", "grep", "find", "ls", "index"],
		dropped: [],
	});

	const narrowParent = ["read", "grep", "bash", "subagent", "ask_user"];
	const capped = effectiveChildTools(agent.tools, narrowParent);
	assert.deepEqual(capped.effective, ["read", "grep"]);
	assert.deepEqual(capped.dropped, ["find", "ls", "index"]);

	assert.deepEqual(effectiveChildTools(undefined, ["read", "subagent", "ask_user", "codemode"]), {
		effective: ["read", "codemode"],
		dropped: [],
	});
	assert.deepEqual(effectiveChildTools(["read", "ask_user"], ["read", "ask_user", "subagent"]), {
		requested: ["read", "ask_user"],
		effective: ["read"],
		dropped: [],
	});
	assert.deepEqual(effectiveChildTools(["read", "write", "mcp__srv__x"], ["read", "bash"]), {
		requested: ["read", "write", "mcp__srv__x"],
		effective: ["read"],
		dropped: ["write", "mcp__srv__x"],
	});
});

test("argv pins session id/dir, model/thinking, exact tools, and MCP gating", () => {
	const agent = explorer();
	const fresh = buildChildArgv({
		agent,
		task: "find the router",
		sessionDir: "/state/subagent",
		sessionId: "subagent-123",
		parentActiveTools: ["read", "grep", "find", "ls", "index", "bash", "subagent"],
		dispatchDefaults: { model: "parent/model", thinkingLevel: "medium" },
		promptPath: "/tmp/prompt.md",
	});
	assert.deepEqual(fresh.effectiveTools, ["read", "grep", "find", "ls", "index"]);
	assert.ok(fresh.args.includes("--session-id"));
	assert.ok(fresh.args.includes("subagent-123"));
	assert.ok(fresh.args.includes("--session-dir"));
	assert.ok(fresh.args.includes("/state/subagent"));
	assert.equal(fresh.args.includes("--no-session"), false);
	assert.equal(fresh.args.includes("--no-extensions"), false);
	assert.deepEqual(fresh.args.slice(fresh.args.indexOf("--model"), fresh.args.indexOf("--model") + 2), [
		"--model",
		"deepseek/deepseek-flash",
	]);
	assert.deepEqual(fresh.args.slice(fresh.args.indexOf("--thinking"), fresh.args.indexOf("--thinking") + 2), [
		"--thinking",
		"low",
	]);
	assert.deepEqual(fresh.args.slice(fresh.args.indexOf("--tools"), fresh.args.indexOf("--tools") + 2), [
		"--tools",
		"read,grep,find,ls,index",
	]);
	assert.ok(fresh.args.includes("--no-mcp"));
	const promptFlag = fresh.args.indexOf("--append-system-prompt");
	assert.deepEqual(fresh.args.slice(promptFlag, promptFlag + 2), ["--append-system-prompt", "/tmp/prompt.md"]);
	assert.equal(fresh.args[fresh.args.length - 1], "Task: find the router");

	const resumed = buildChildArgv({
		agent,
		task: "now trace callers",
		sessionDir: "/state/subagent",
		sessionId: "ignored-on-resume",
		parentActiveTools: ["read", "grep", "find", "ls", "index"],
		dispatchDefaults: {},
		resumeSessionFile: "/state/subagent/2026_subagent-123.jsonl",
	});
	assert.deepEqual(resumed.args.slice(resumed.args.indexOf("--session"), resumed.args.indexOf("--session") + 2), [
		"--session",
		"/state/subagent/2026_subagent-123.jsonl",
	]);
	assert.equal(resumed.args.includes("--session-id"), false);
	assert.ok(resumed.args.includes("--session-dir"));
	assert.ok(resumed.args.includes("--no-mcp"));
});

test("MCP is only left reachable when the effective tool set includes a path to it", () => {
	assert.equal(needsNoMcp(["read", "grep"]), true);
	assert.equal(needsNoMcp([]), true);
	assert.equal(needsNoMcp(["read", "codemode"]), false);
	assert.equal(needsNoMcp(["tool_search"]), false);
	assert.equal(needsNoMcp(["mcp__radius__search"]), false);
	assert.equal(needsNoMcp(["read_mcp_resource"]), false);
	assert.equal(isMcpReachTool("codemode"), true);
	assert.equal(isMcpReachTool("mcp__github__issues"), true);
	assert.equal(isMcpReachTool("read"), false);

	const withCodemode = buildChildArgv({
		agent: {
			name: "worker",
			description: "worker",
			systemPrompt: "",
			source: "user",
			filePath: "/w.md",
		},
		task: "work",
		sessionDir: "/state/subagent",
		sessionId: "subagent-1",
		parentActiveTools: ["read", "codemode", "subagent"],
		dispatchDefaults: {},
	});
	const toolsFlag = withCodemode.args.indexOf("--tools");
	assert.equal(withCodemode.args[toolsFlag + 1], "read,codemode");
	assert.equal(withCodemode.args.includes("--no-mcp"), false);

	const empty = buildChildArgv({
		agent: {
			name: "worker",
			description: "worker",
			systemPrompt: "",
			source: "user",
			filePath: "/w.md",
		},
		task: "work",
		sessionDir: "/state/subagent",
		sessionId: "subagent-1",
		parentActiveTools: ["subagent"],
		dispatchDefaults: {},
	});
	assert.ok(empty.args.includes("--no-tools"));
	assert.ok(empty.args.includes("--no-mcp"));
});

test("the fresh-session id warning is stripped from stderr while other lines stay", () => {
	const warning =
		"Warning: No project session found with id 'subagent-123'; creating a new session with that id.";
	assert.equal(stripKnownSessionWarning(`${warning}\n`), "");
	assert.equal(stripKnownSessionWarning(`real warning\n${warning}\nreal error\n`), "real warning\nreal error\n");
	assert.equal(stripKnownSessionWarning("real error\n"), "real error\n");
});

test("chain substitution keeps dollar sequences in prior output literal", () => {
	assert.equal(
		substitutePrevious("first\n{previous}\n{previous}", "cost $& $$ $' $`"),
		"first\ncost $& $$ $' $`\ncost $& $$ $' $`",
	);
});

test("depth guard blocks children at a fixed max depth of one", () => {
	assert.equal(parseSubagentDepth({}), 0);
	assert.equal(parseSubagentDepth({ PI_SUBAGENT_DEPTH: "2" }), 2);
	assert.equal(parseSubagentDepth({ PI_SUBAGENT_DEPTH: "garbage" }), 0);

	assert.equal(isDepthBlocked({}), false);
	assert.equal(isDepthBlocked({ PI_SUBAGENT_DEPTH: "1" }), true);
	assert.equal(isDepthBlocked({ PI_SUBAGENT_DEPTH: "1", PI_SUBAGENT_MAX_DEPTH: "2" }), true);
	assert.equal(isDepthBlocked({ PI_SUBAGENT_DEPTH: "2" }), true);

	assert.deepEqual(childEnv({ PATH: "/bin" }, 0).PI_SUBAGENT_DEPTH, "1");
	assert.deepEqual(childEnv({ PI_SUBAGENT_DEPTH: "1" }).PI_SUBAGENT_DEPTH, "2");
	const cleaned = childEnv({
		PATH: "/bin",
		PI_SESSION_FILE: "/parent.jsonl",
		PI_SESSION_ID: "parent-id",
		PI_PROVIDER: "parent-provider",
		PI_MODEL: "parent-model",
		PI_REASONING_LEVEL: "high",
	});
	assert.equal(cleaned.PI_SESSION_FILE, undefined);
	assert.equal(cleaned.PI_SESSION_ID, undefined);
	assert.equal(cleaned.PI_PROVIDER, undefined);
	assert.equal(cleaned.PI_MODEL, undefined);
	assert.equal(cleaned.PI_REASONING_LEVEL, undefined);
	assert.equal(cleaned.PI_SUBAGENT_DEPTH, "1");
});
