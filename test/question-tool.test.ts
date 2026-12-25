import assert from "node:assert/strict";
import test from "node:test";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import questionExtension from "../extensions/question/index.ts";

type ToolDefinition = {
	name: string;
	exposure?: string;
	executionMode?: string;
	execute: (
		toolCallId: string,
		params: { questions: Array<Record<string, unknown>> },
		signal: AbortSignal | undefined,
		onUpdate: undefined,
		ctx: Record<string, unknown>,
	) => Promise<{ content: Array<{ type: string; text?: string }>; details?: Record<string, unknown>; isError?: boolean }>;
};

function loadTool(): ToolDefinition {
	const tools: ToolDefinition[] = [];
	const pi = {
		registerTool(tool: ToolDefinition) {
			tools.push(tool);
		},
	} as unknown as ExtensionAPI;
	questionExtension(pi);
	assert.equal(tools.length, 1);
	return tools[0]!;
}

const validParams = {
	questions: [
		{
			id: "scope",
			label: "Scope",
			prompt: "Which scope?",
			options: [{ value: "keep", label: "Keep existing" }],
		},
	],
};

test("registers ask_user as a sequential model-only tool", () => {
	const tool = loadTool();
	assert.equal(tool.name, "ask_user");
	assert.equal(tool.exposure, "model-only");
	assert.equal(tool.executionMode, "sequential");
});

test("returns an error result outside TUI and for invalid input", async () => {
	const tool = loadTool();
	const nonTui = await tool.execute("call-1", validParams, undefined, undefined, { mode: "json" });
	assert.equal(nonTui.isError, true);
	assert.match(nonTui.content[0]?.text ?? "", /interactive TUI sessions/);
	assert.equal(nonTui.details?.cancelled, true);

	const invalid = await tool.execute(
		"call-2",
		{ questions: [{ ...validParams.questions[0], id: " " }] },
		undefined,
		undefined,
		{ mode: "tui" },
	);
	assert.equal(invalid.isError, true);
	assert.match(invalid.content[0]?.text ?? "", /non-empty/);
});

test("shows the questionnaire with blocked status and formats TUI answers", async () => {
	const tool = loadTool();
	let blocked: { kind?: string; message?: string } | undefined;
	const result = await tool.execute("call-3", validParams, undefined, undefined, {
		mode: "tui",
		ui: {
			custom: async (_factory: unknown, options?: { blocked?: { kind?: string; message?: string } }) => {
				blocked = options?.blocked;
				return {
					questions: [
						{
							id: "scope",
							label: "Scope",
							prompt: "Which scope?",
							options: [{ value: "keep", label: "Keep existing" }],
							allowOther: true,
						},
					],
					answers: [{ id: "scope", value: "keep", label: "Keep existing", wasCustom: false, index: 1 }],
					cancelled: false,
				};
			},
		},
	});
	assert.equal(blocked?.kind, "question");
	assert.equal(blocked?.message, "Which scope?");
	assert.match(result.content[0]?.text ?? "", /Scope: user selected: 1\. Keep existing \(value: keep\)/);
	assert.equal(result.details?.cancelled, false);
});
