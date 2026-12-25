/**
 * Subagent — agent discovery and configuration.
 *
 * Agents are Markdown files with YAML frontmatter (`name`, `description`,
 * optional `tools`, `model`, and `thinking`). Bundled agents ship beside this
 * extension, user agents live in `<agent dir>/agents`, and project agents in
 * the nearest `.pi/agents` are loaded only when the project is trusted.
 *
 * Derived from [earendil-works/pi
 * `examples/extensions/subagent/agents.ts`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/examples/extensions/subagent/agents.ts)
 * (MIT, Copyright (c) 2026 Earendil Inc.) — added bundled agents, `thinking`,
 * and trust-gated project discovery.
 */

import * as fs from "node:fs";
import * as path from "node:path";

import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { CONFIG_DIR_NAME, getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";

export type AgentScope = "user" | "project" | "both";
export type AgentSource = "bundled" | "user" | "project";

export interface AgentConfig {
	name: string;
	description: string;
	tools?: string[];
	model?: string;
	thinking?: ThinkingLevel;
	systemPrompt: string;
	source: AgentSource;
	filePath: string;
}

export interface AgentDiscoveryResult {
	agents: AgentConfig[];
	projectAgentsDir: string | null;
}

export interface DiscoverOptions {
	cwd: string;
	scope: AgentScope;
	/** Package-local bundled agents directory. */
	bundledDir?: string;
	/** Override for tests; defaults to `<agent dir>/agents`. */
	userDir?: string;
	/** Whether project-local agents may be loaded. */
	projectTrusted?: boolean;
}

type AgentFrontmatter = {
	name?: unknown;
	description?: unknown;
	tools?: unknown;
	model?: unknown;
	thinking?: unknown;
};

const THINKING_LEVELS = new Set<string>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

/**
 * Normalize a frontmatter `tools` value to a list of tool names. Both a
 * comma-separated string and a YAML array are accepted; anything else yields
 * `undefined` instead of throwing, so one bad file cannot break discovery.
 */
export function parseToolList(value: unknown): string[] | undefined {
	const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
	const tools = raw
		.filter((tool): tool is string => typeof tool === "string")
		.map((tool) => tool.trim())
		.filter(Boolean);
	return tools.length > 0 ? tools : undefined;
}

function parseThinking(value: unknown): ThinkingLevel | undefined {
	if (typeof value !== "string") return undefined;
	const level = value.trim();
	return THINKING_LEVELS.has(level) ? (level as ThinkingLevel) : undefined;
}

/** Parse one agent Markdown file. Returns undefined for incomplete frontmatter. */
export function parseAgentFile(
	content: string,
	source: AgentSource,
	filePath: string,
): AgentConfig | undefined {
	const { frontmatter, body } = parseFrontmatter<AgentFrontmatter>(content);
	if (typeof frontmatter.name !== "string" || typeof frontmatter.description !== "string") return undefined;
	const name = frontmatter.name.trim();
	const description = frontmatter.description.trim();
	if (!name || !description) return undefined;

	return {
		name,
		description,
		tools: parseToolList(frontmatter.tools),
		model:
			typeof frontmatter.model === "string" && frontmatter.model.trim()
				? frontmatter.model.trim()
				: undefined,
		thinking: parseThinking(frontmatter.thinking),
		systemPrompt: body,
		source,
		filePath,
	};
}

export function loadAgentsFromDir(dir: string, source: AgentSource): AgentConfig[] {
	const agents: AgentConfig[] = [];
	if (!fs.existsSync(dir)) return agents;

	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return agents;
	}

	for (const entry of entries) {
		if (!entry.name.endsWith(".md")) continue;
		if (!entry.isFile() && !entry.isSymbolicLink()) continue;
		const filePath = path.join(dir, entry.name);
		let content: string;
		try {
			content = fs.readFileSync(filePath, "utf-8");
		} catch {
			continue;
		}
		let agent: AgentConfig | undefined;
		try {
			agent = parseAgentFile(content, source, filePath);
		} catch {
			// Malformed YAML in one agent file must not break discovery for the rest.
			continue;
		}
		if (agent) agents.push(agent);
	}
	return agents;
}

function isDirectory(candidate: string): boolean {
	try {
		return fs.statSync(candidate).isDirectory();
	} catch {
		return false;
	}
}

export function findNearestProjectAgentsDir(cwd: string): string | null {
	let currentDir = path.resolve(cwd);
	for (;;) {
		const candidate = path.join(currentDir, CONFIG_DIR_NAME, "agents");
		if (isDirectory(candidate)) return candidate;
		const parentDir = path.dirname(currentDir);
		if (parentDir === currentDir) return null;
		currentDir = parentDir;
	}
}

export function discoverAgents(options: DiscoverOptions): AgentDiscoveryResult {
	const userDir = options.userDir ?? path.join(getAgentDir(), "agents");
	const projectAgentsDir = findNearestProjectAgentsDir(options.cwd);

	const bundledAgents = options.bundledDir ? loadAgentsFromDir(options.bundledDir, "bundled") : [];
	const userAgents = options.scope === "project" ? [] : loadAgentsFromDir(userDir, "user");
	const projectAgents =
		options.scope === "user" || !projectAgentsDir || !options.projectTrusted
			? []
			: loadAgentsFromDir(projectAgentsDir, "project");

	// Precedence: bundled < user < project.
	const agentMap = new Map<string, AgentConfig>();
	for (const agent of bundledAgents) agentMap.set(agent.name, agent);
	for (const agent of userAgents) agentMap.set(agent.name, agent);
	for (const agent of projectAgents) agentMap.set(agent.name, agent);

	return { agents: Array.from(agentMap.values()), projectAgentsDir };
}

export function formatAgentList(
	agents: AgentConfig[],
	maxItems = 20,
): { text: string; remaining: number } {
	if (agents.length === 0) return { text: "none", remaining: 0 };
	const listed = agents.slice(0, maxItems);
	const remaining = agents.length - listed.length;
	return {
		text: listed.map((agent) => `${agent.name} (${agent.source}): ${agent.description}`).join("; "),
		remaining,
	};
}
