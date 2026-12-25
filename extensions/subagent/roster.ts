/**
 * Subagent — concise roster rendering for the parent system prompt.
 *
 * The example only takes an agent name and never tells the model which agents
 * exist. This module turns discovered agents into a short, bounded section.
 * Project agents are repo-controlled prompt text, so they are never listed
 * unless the project is trusted.
 */

import type { AgentConfig } from "./agents.ts";

export const ROSTER_MAX_AGENTS = 20;
export const ROSTER_DESCRIPTION_MAX = 90;
export const ROSTER_TOTAL_MAX = 1200;

export interface RosterOptions {
	trusted?: boolean;
	maxAgents?: number;
	maxDescription?: number;
	maxTotal?: number;
}

function cleanDescription(description: string): string {
	return description.replace(/\s+/g, " ").trim();
}

function truncateDescription(description: string, max: number): string {
	if (description.length <= max) return description;
	if (max <= 1) return description.slice(0, max);
	return `${description.slice(0, max - 1).trimEnd()}…`;
}

export function eligibleForRoster(agents: AgentConfig[], trusted = false): AgentConfig[] {
	return agents.filter((agent) => agent.source !== "project" || trusted);
}

export function formatRoster(agents: AgentConfig[], options: RosterOptions = {}): string {
	const maxAgents = options.maxAgents ?? ROSTER_MAX_AGENTS;
	const maxDescription = options.maxDescription ?? ROSTER_DESCRIPTION_MAX;
	const maxTotal = options.maxTotal ?? ROSTER_TOTAL_MAX;
	const eligible = eligibleForRoster(agents, options.trusted);
	if (eligible.length === 0) return "No subagent agents are available.";

	const lines: string[] = [];
	let size = 0;
	for (const agent of eligible) {
		if (lines.length >= maxAgents) break;
		const line = `- ${agent.name}: ${truncateDescription(cleanDescription(agent.description), maxDescription)}`;
		const remaining = eligible.length - lines.length - 1;
		const suffix = remaining > 0 ? `\n- ... ${remaining} more` : "";
		const separator = lines.length > 0 ? 1 : 0;
		if (size + separator + line.length + suffix.length > maxTotal) break;
		lines.push(line);
		size += separator + line.length;
	}

	if (lines.length === 0) return "No subagent agents are available.";
	const remaining = eligible.length - lines.length;
	let text = lines.join("\n");
	if (remaining > 0) text += `\n- ... ${remaining} more`;
	return text;
}
