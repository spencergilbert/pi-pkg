/**
 * Subagent — delegate tasks to specialized child agents.
 *
 * Ported and adapted from [earendil-works/pi
 * `examples/extensions/subagent/index.ts`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/examples/extensions/subagent/index.ts)
 * (MIT, Copyright (c) 2026 Earendil Inc.) — modularized into inbound discovery,
 * roster, runner, session, usage, and UI pieces; added bundled agents,
 * persistent child sessions and resume, parent usage accounting, a depth guard,
 * and a parent-active tool ceiling.
 *
 * Modes (foreground only):
 *   single:   { agent, task }                    (+ resume: "<session file|id>")
 *   parallel: { tasks: [{ agent, task, cwd? }] } (max 8 tasks, 4 concurrent)
 *   chain:    { chain: [{ agent, task, cwd? }] } ({previous} placeholder)
 *
 * Child sessions are kept under `<session base>/subagent/`; use
 * `pi --session <sessionFile>` or the tool's resume path to continue one.
 * Project agents in `.pi/agents` load only when the project is trusted.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { StringEnum } from "@earendil-works/pi-ai";
import { type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import {
	type AgentConfig,
	type AgentScope,
	discoverAgents,
	findNearestProjectAgentsDir,
	formatAgentList,
} from "./agents.ts";
import { formatRoster } from "./roster.ts";
import {
	MAX_CONCURRENCY,
	MAX_PARALLEL_TASKS,
	type DispatchDefaults,
	type OnUpdateCallback,
	type SingleResult,
	type SubagentDetails,
	createUnstartedResult,
	getFinalOutput,
	getResultOutput,
	isDepthBlocked,
	isFailedResult,
	parseSubagentDepth,
	runSingleAgent,
	substitutePrevious,
	truncateModelOutput,
	truncateParallelOutput,
} from "./runner.ts";
import { createSessionId, ensureSessionDir, readSessionId, resolveResumeFile } from "./sessions.ts";
import { renderSubagentCall, renderSubagentResult } from "./ui.ts";
import { emptyTaskUsage, recordResultUsage } from "./usage.ts";

const BUNDLED_AGENTS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "agents");

function realPathSafe(target: string): string {
	try {
		return fs.realpathSync(target);
	} catch {
		return path.resolve(target);
	}
}

function discoveryFor(ctx: ExtensionContext, cwd: string, scope: AgentScope) {
	const sessionProjectDir = ctx.isProjectTrusted() ? findNearestProjectAgentsDir(ctx.cwd) : null;
	const projectDir = findNearestProjectAgentsDir(cwd);
	const trusted =
		sessionProjectDir !== null &&
		projectDir !== null &&
		realPathSafe(sessionProjectDir) === realPathSafe(projectDir);
	return discoverAgents({
		cwd,
		scope,
		bundledDir: BUNDLED_AGENTS_DIR,
		projectTrusted: trusted,
	});
}

interface ResolvedAgent {
	agent?: AgentConfig;
	available: AgentConfig[];
	cwd: string;
}

function resolveAgent(ctx: ExtensionContext, scope: AgentScope, name: string, cwd?: string): ResolvedAgent {
	const effectiveCwd = path.resolve(ctx.cwd, cwd ?? ".");
	const discovery = discoveryFor(ctx, effectiveCwd, scope);
	return {
		agent: discovery.agents.find((candidate) => candidate.name === name),
		available: discovery.agents,
		cwd: effectiveCwd,
	};
}

function sessionSuffix(result: SingleResult): string {
	if (result.sessionFile) return `\n\nSession: \`${result.sessionFile}\``;
	if (result.sessionId) return `\n\nSession id: \`${result.sessionId}\``;
	return "";
}

function sessionLabel(result: SingleResult): string {
	return result.sessionFile ?? result.sessionId ?? "";
}

async function mapWithConcurrencyLimit<TIn, TOut>(
	items: TIn[],
	concurrency: number,
	fn: (item: TIn, index: number) => Promise<TOut>,
): Promise<TOut[]> {
	if (items.length === 0) return [];
	const limit = Math.max(1, Math.min(concurrency, items.length));
	const results: TOut[] = new Array(items.length);
	let nextIndex = 0;
	const workers = new Array(limit).fill(null).map(async () => {
		for (;;) {
			const current = nextIndex++;
			if (current >= items.length) return;
			results[current] = await fn(items[current], current);
		}
	});
	await Promise.all(workers);
	return results;
}

const TaskItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task to delegate to the agent" }),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
});

const ChainItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task with optional {previous} placeholder for prior output" }),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
});

const AgentScopeSchema = StringEnum(["user", "project", "both"] as const, {
	description: 'Which agent directories to use. Default: "both" (project agents load only when the project is trusted).',
	default: "both",
});

const SubagentParams = Type.Object({
	agent: Type.Optional(Type.String({ description: "Name of the agent to invoke (for single mode)" })),
	task: Type.Optional(Type.String({ description: "Task to delegate (for single mode)" })),
	tasks: Type.Optional(Type.Array(TaskItem, { description: "Array of {agent, task} for parallel execution" })),
	chain: Type.Optional(Type.Array(ChainItem, { description: "Array of {agent, task} for sequential execution" })),
	agentScope: Type.Optional(AgentScopeSchema),
	resume: Type.Optional(
		Type.String({
			description: "Single mode only: child session file path or session id to continue with a follow-up task.",
		}),
	),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process (single mode)" })),
});

export default function subagentExtension(pi: ExtensionAPI) {
	// At the depth limit, hide the tool entirely: a child cannot delegate further.
	if (isDepthBlocked(process.env)) return;

	// Tool execute results cannot set runtime error state directly, so patch it through the result hook.
	pi.on("tool_result", (event) => {
		if (event.toolName !== "subagent") return;
		const details = event.details as SubagentDetails | undefined;
		if (details?.isError) return { isError: true };
	});

	// Keep the roster current with trust state and inject it as prompt guidance.
	pi.on("before_agent_start", (event, ctx) => {
		if (isDepthBlocked(process.env)) return;
		const discovery = discoveryFor(ctx, ctx.cwd, "both");
		const roster = formatRoster(discovery.agents, { trusted: ctx.isProjectTrusted() });
		event.systemPromptOptions.sections.subagent = [
			"### Subagent agents",
			"Agents available to the `subagent` tool (default scope `both`):",
			roster,
			"Use subagent with agent+task for a single delegation, tasks for parallel work, or chain for sequential steps with {previous}.",
			"Session paths returned by subagent can be passed back as `resume` (with agent+task) to continue that child.",
		].join("\n");
	});

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: [
			"Delegate tasks to specialized subagents with isolated context.",
			"Modes: single (agent + task), parallel (tasks array), chain (sequential with {previous} placeholder).",
			"Single mode accepts `resume` with a returned child session file or id plus agent + task.",
			"The active agent roster is listed in the subagent section of the system prompt.",
			"Child tools and MCP reach never exceed the invoking session's active tools.",
		].join(" "),
		promptSnippet: "Delegate isolated tasks to a specialized subagent from the subagent roster",
		promptGuidelines: [
			"Use subagent when a task fits an agent listed in the subagent system-prompt section and can run in a fresh context; pass the returned session path as resume to follow up.",
		],
		parameters: SubagentParams,

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const makeDetails =
				(mode: "single" | "parallel" | "chain", forceError = false) =>
				(results: SingleResult[]): SubagentDetails => ({
					mode,
					results,
					isError: forceError || results.some(isFailedResult),
				});

			if (isDepthBlocked(process.env)) {
				return {
					content: [
						{
							type: "text",
							text: "Subagent delegation is blocked here: PI_SUBAGENT_DEPTH has reached the configured limit.",
						},
					],
					details: makeDetails("single", true)([]),
				};
			}

			const agentScope = (params.agentScope ?? "both") as AgentScope;
			const dispatchDefaults: DispatchDefaults = {
				model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
				thinkingLevel: ctx.thinkingLevel,
			};
			const parentActiveTools = pi.getActiveTools();
			const depth = parseSubagentDepth(process.env);
			const discovery = discoveryFor(ctx, ctx.cwd, agentScope);
			const agents = discovery.agents;

			const hasChain = (params.chain?.length ?? 0) > 0;
			const hasTasks = (params.tasks?.length ?? 0) > 0;
			const hasSingle = Boolean(params.agent && params.task);
			const modeCount = Number(hasChain) + Number(hasTasks) + Number(hasSingle);

			if (modeCount !== 1) {
				const available = formatAgentList(agents).text;
				return {
					content: [
						{
							type: "text",
							text: `Invalid parameters. Provide exactly one mode.\nAvailable agents: ${available}`,
						},
					],
					details: makeDetails("single", true)([]),
				};
			}
			if (params.resume && (hasChain || hasTasks)) {
				return {
					content: [{ type: "text", text: "Invalid parameters. `resume` is only supported in single mode." }],
					details: makeDetails(hasChain ? "chain" : "parallel", true)([]),
				};
			}

			const resolvedChain = (params.chain ?? []).map((step) => resolveAgent(ctx, agentScope, step.agent, step.cwd));
			const resolvedTasks = (params.tasks ?? []).map((task) => resolveAgent(ctx, agentScope, task.agent, task.cwd));
			const resolvedSingle = params.agent ? resolveAgent(ctx, agentScope, params.agent, params.cwd) : undefined;

			const sessionDir = await ensureSessionDir(ctx.sessionManager.getSessionDir());

			if (params.chain && params.chain.length > 0) {
				const results: SingleResult[] = [];
				let previousOutput = "";

				for (let i = 0; i < params.chain.length; i++) {
					const step = params.chain[i];
					const taskWithContext = substitutePrevious(step.task, previousOutput);
					const resolved = resolvedChain[i];

					const chainUpdate: OnUpdateCallback | undefined = onUpdate
						? (partial) => {
								const currentResult = partial.details?.results[0];
								if (currentResult) {
									onUpdate({
										content: partial.content,
										details: makeDetails("chain")([...results, currentResult]),
									});
								}
							}
						: undefined;

					let result: SingleResult;
					if (!resolved.agent) {
						const available = formatAgentList(resolved.available).text;
						result = createUnstartedResult({
							agent: step.agent,
							task: taskWithContext,
							step: i + 1,
							status: "failed",
							errorMessage: `Unknown agent: "${step.agent}". Available agents: ${available}.`,
							cwd: resolved.cwd,
						});
					} else {
						result = await runSingleAgent({
							agent: resolved.agent,
							agentName: step.agent,
							task: taskWithContext,
							cwd: resolved.cwd,
							sessionDir,
							sessionId: createSessionId(),
							parentActiveTools,
							dispatchDefaults,
							depth,
							step: i + 1,
							signal,
							onUpdate: chainUpdate,
							makeDetails: makeDetails("chain"),
						});
					}
					results.push(result);
					recordResultUsage(pi, result);

					if (isFailedResult(result)) {
						const errorMsg = getResultOutput(result);
						return {
							content: [
								{
									type: "text",
									text: truncateModelOutput(
										`Chain stopped at step ${i + 1} (${step.agent}): ${errorMsg}${sessionSuffix(result)}`,
									),
								},
							],
							details: makeDetails("chain")(results),
						};
					}
					previousOutput = getFinalOutput(result.messages);
				}
				const last = results[results.length - 1];
				return {
					content: [
						{
							type: "text",
							text: truncateModelOutput(
								`${getFinalOutput(last.messages) || "(no output)"}${sessionSuffix(last)}`,
							),
						},
					],
					details: makeDetails("chain")(results),
				};
			}

			if (params.tasks && params.tasks.length > 0) {
				if (params.tasks.length > MAX_PARALLEL_TASKS) {
					return {
						content: [
							{
								type: "text",
								text: `Too many parallel tasks (${params.tasks.length}). Max is ${MAX_PARALLEL_TASKS}.`,
							},
						],
						details: makeDetails("parallel", true)([]),
					};
				}

				const allResults: SingleResult[] = new Array(params.tasks.length);
				for (let i = 0; i < params.tasks.length; i++) {
					allResults[i] = {
						agent: params.tasks[i].agent,
						agentSource: "unknown",
						task: params.tasks[i].task,
						status: "pending",
						exitCode: null,
						messages: [],
						stderr: "",
						usage: emptyTaskUsage(),
					};
				}

				const emitParallelUpdate = () => {
					if (!onUpdate) return;
					const running = allResults.filter((result) => result.status === "running").length;
					const pending = allResults.filter((result) => result.status === "pending").length;
					const done = allResults.length - running - pending;
					onUpdate({
						content: [
							{
								type: "text",
								text: `Parallel: ${done}/${allResults.length} done, ${running} running, ${pending} pending...`,
							},
						],
						details: makeDetails("parallel")([...allResults]),
					});
				};

				const results = await mapWithConcurrencyLimit(params.tasks, MAX_CONCURRENCY, async (task, index) => {
					const resolved = resolvedTasks[index];
					let result: SingleResult;
					if (!resolved.agent) {
						const available = formatAgentList(resolved.available).text;
						result = createUnstartedResult({
							agent: task.agent,
							task: task.task,
							status: "failed",
							errorMessage: `Unknown agent: "${task.agent}". Available agents: ${available}.`,
							cwd: resolved.cwd,
						});
					} else {
						result = await runSingleAgent({
							agent: resolved.agent,
							agentName: task.agent,
							task: task.task,
							cwd: resolved.cwd,
							sessionDir,
							sessionId: createSessionId(),
							parentActiveTools,
							dispatchDefaults,
							depth,
							signal,
							onUpdate: (partial) => {
								if (partial.details?.results[0]) {
									allResults[index] = partial.details.results[0];
									emitParallelUpdate();
								}
							},
							makeDetails: makeDetails("parallel"),
						});
					}
					recordResultUsage(pi, result);
					allResults[index] = result;
					emitParallelUpdate();
					return result;
				});

				const successCount = results.filter((result) => !isFailedResult(result)).length;
				const summaries = results.map((result) => {
					const output = truncateParallelOutput(getResultOutput(result));
					const status =
						isFailedResult(result) && result.stopReason && result.stopReason !== "end"
							? `${result.status} (${result.stopReason})`
							: result.status;
					const session = sessionLabel(result);
					return `### [${result.agent}] ${status}${session ? ` (session: ${session})` : ""}\n\n${output}`;
				});
				return {
					content: [
						{
							type: "text",
							text: `Parallel: ${successCount}/${results.length} succeeded\n\n${summaries.join("\n\n---\n\n")}`,
						},
					],
					details: makeDetails("parallel")(results),
				};
			}

			if (params.agent && params.task && resolvedSingle) {
				let resumeSessionFile: string | undefined;
				let resumeSessionId: string | undefined;
				if (params.resume) {
					resumeSessionFile = await resolveResumeFile(sessionDir, params.resume);
					if (!resumeSessionFile) {
						const result = createUnstartedResult({
							agent: params.agent,
							agentSource: resolvedSingle.agent?.source,
							task: params.task,
							status: "failed",
							errorMessage: `Resume session not found: "${params.resume}". Pass a child session id or a file under the subagent session directory.`,
							sessionFile: undefined,
							cwd: resolvedSingle.cwd,
						});
						return {
							content: [
								{
									type: "text",
									text: `Resume session not found: "${params.resume}". Pass a child session id or a file under the subagent session directory.`,
								},
							],
							details: makeDetails("single")([result]),
						};
					}
					resumeSessionId = await readSessionId(resumeSessionFile);
				}

				let result: SingleResult;
				if (!resolvedSingle.agent) {
					const available = formatAgentList(resolvedSingle.available).text;
					result = createUnstartedResult({
						agent: params.agent,
						task: params.task,
						status: "failed",
						errorMessage: `Unknown agent: "${params.agent}". Available agents: ${available}.`,
						sessionFile: resumeSessionFile,
						sessionId: resumeSessionId,
						cwd: resolvedSingle.cwd,
					});
				} else {
					result = await runSingleAgent({
						agent: resolvedSingle.agent,
						agentName: params.agent,
						task: params.task,
						cwd: resolvedSingle.cwd,
						sessionDir,
						sessionId: resumeSessionId ?? createSessionId(),
						parentActiveTools,
						dispatchDefaults,
						depth,
						signal,
						resumeSessionFile,
						onUpdate,
						makeDetails: makeDetails("single"),
					});
				}
				recordResultUsage(pi, result);

				const isError = isFailedResult(result);
				if (isError) {
					const errorMsg = getResultOutput(result);
					return {
						content: [
							{
								type: "text",
								text: truncateModelOutput(`Agent ${result.stopReason || result.status}: ${errorMsg}${sessionSuffix(result)}`),
							},
						],
						details: makeDetails("single")([result]),
					};
				}
				return {
					content: [
						{
							type: "text",
							text: truncateModelOutput(`${getFinalOutput(result.messages) || "(no output)"}${sessionSuffix(result)}`),
						},
					],
					details: makeDetails("single")([result]),
				};
			}

			const available = formatAgentList(agents).text;
			return {
				content: [{ type: "text", text: `Invalid parameters. Available agents: ${available}` }],
				details: makeDetails("single", true)([]),
			};
		},

		renderCall(args, theme) {
			return renderSubagentCall(args, theme);
		},

		renderResult(result, options, theme) {
			return renderSubagentResult(result as AgentToolResult<SubagentDetails>, options, theme);
		},
	});
}
