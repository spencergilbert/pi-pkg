import assert from "node:assert/strict";
import test from "node:test";

import { KeybindingsManager, TUI_KEYBINDINGS, visibleWidth } from "@earendil-works/pi-tui";

import { normalizeQuestions, type QuestionInput, type QuestionnaireResult } from "../extensions/question/spec.ts";
import {
	createQuestionnaireComponent,
	type QuestionKeybindings,
	type QuestionTheme,
	type QuestionTui,
} from "../extensions/question/ui.ts";

const UP = "\x1b[A";
const DOWN = "\x1b[B";
const RIGHT = "\x1b[C";
const LEFT = "\x1b[D";
const ENTER = "\r";
const ESC = "\x1b";

const theme: QuestionTheme = {
	fg: (_color, text) => text,
	bg: (_color, text) => text,
};

function harness(input: QuestionInput[], options: { signal?: AbortSignal } = {}) {
	const questions = normalizeQuestions(input);
	const results: QuestionnaireResult[] = [];
	let renders = 0;
	const tui: QuestionTui = {
		requestRender: () => {
			renders += 1;
		},
		terminal: { rows: 24 },
	};
	const keybindings: QuestionKeybindings = new KeybindingsManager(TUI_KEYBINDINGS);
	const component = createQuestionnaireComponent(
		questions,
		tui,
		theme,
		keybindings,
		(result) => results.push(result),
		options.signal,
	);
	return { component, results, renders: () => renders };
}

const singleQuestion: QuestionInput = {
	id: "scope",
	label: "Scope",
	prompt: "Which scope?",
	options: [
		{ value: "keep", label: "Keep existing", description: "Only touch the new part" },
		{ value: "replace", label: "Replace all" },
	],
};

const twoQuestions: QuestionInput[] = [
	singleQuestion,
	{
		id: "mode",
		label: "Mode",
		prompt: "Which mode?",
		options: [
			{ value: "fast", label: "Fast" },
			{ value: "safe", label: "Safe" },
		],
	},
];

test("single question renders options and descriptions and submits the selection", () => {
	const { component, results } = harness([singleQuestion]);
	const rendered = component.render(80).join("\n");
	assert.match(rendered, /Which scope\?/);
	assert.match(rendered, /Keep existing/);
	assert.match(rendered, /Only touch the new part/);
	assert.match(rendered, /Replace all/);
	assert.match(rendered, /Other/);

	component.handleInput(DOWN);
	component.handleInput(ENTER);
	assert.deepEqual(results, [
		{
			questions: normalizeQuestions([singleQuestion]),
			answers: [{ id: "scope", value: "replace", label: "Replace all", wasCustom: false, index: 2 }],
			cancelled: false,
		},
	]);
});

test("multi-question tabs advance, require all answers, and submit in order", () => {
	const { component, results } = harness(twoQuestions);
	const first = component.render(80).join("\n");
	assert.match(first, /□ Scope/);
	assert.match(first, /□ Mode/);
	assert.match(first, /✓ Submit/);

	component.handleInput(ENTER);
	assert.match(component.render(80).join("\n"), /Which mode\?/);
	component.handleInput(DOWN);
	component.handleInput(ENTER);
	const submitView = component.render(80).join("\n");
	assert.match(submitView, /Ready to submit/);
	assert.match(submitView, /Scope: Keep existing/);
	assert.match(submitView, /Mode: Safe/);

	component.handleInput(ENTER);
	assert.deepEqual(results, [
		{
			questions: normalizeQuestions(twoQuestions),
			answers: [
				{ id: "scope", value: "keep", label: "Keep existing", wasCustom: false, index: 1 },
				{ id: "mode", value: "safe", label: "Safe", wasCustom: false, index: 2 },
			],
			cancelled: false,
		},
	]);
});

test("multi-question navigation cannot submit with unanswered questions", () => {
	const { component, results } = harness(twoQuestions);
	component.handleInput(LEFT);
	const submitView = component.render(80).join("\n");
	assert.match(submitView, /Unanswered: Scope, Mode/);
	component.handleInput(ENTER);
	assert.equal(results.length, 0);

	component.handleInput(LEFT);
	assert.match(component.render(80).join("\n"), /Which mode\?/);
	component.handleInput(ENTER);
	assert.match(component.render(80).join("\n"), /Unanswered: Scope/);
	component.handleInput(ENTER);
	assert.equal(results.length, 0);
});

test("Other opens the inline editor, supports typing, and saves a custom answer", () => {
	const { component, results } = harness([singleQuestion]);
	component.handleInput(DOWN);
	component.handleInput(DOWN);
	component.handleInput(ENTER);
	assert.match(component.render(80).join("\n"), /Your answer:/);

	for (const char of "custom") component.handleInput(char);
	component.handleInput(ENTER);
	assert.equal(results.length, 1);
	assert.deepEqual(results[0]?.answers, [
		{ id: "scope", value: "custom", label: "custom", wasCustom: true },
	]);
});

test("Esc leaves the editor and a second Esc cancels; abort also cancels", () => {
	const { component, results } = harness([singleQuestion]);
	component.handleInput(DOWN);
	component.handleInput(DOWN);
	component.handleInput(ENTER);
	assert.match(component.render(80).join("\n"), /Your answer:/);

	component.handleInput(ESC);
	assert.doesNotMatch(component.render(80).join("\n"), /Your answer:/);
	assert.equal(results.length, 0);

	component.handleInput(ESC);
	assert.equal(results.length, 1);
	assert.equal(results[0]?.cancelled, true);
	assert.deepEqual(results[0]?.answers, []);
	component.handleInput(ENTER);
	assert.equal(results.length, 1);

	const controller = new AbortController();
	const aborted = harness([singleQuestion], { signal: controller.signal });
	controller.abort();
	assert.equal(aborted.results.length, 1);
	assert.equal(aborted.results[0]?.cancelled, true);
});

test("width-safe rendering and cached frames hold for normal and editor views", () => {
	const { component } = harness([singleQuestion]);
	for (const width of [4, 10, 20, 80]) {
		for (const line of component.render(width)) {
			assert.ok(visibleWidth(line) <= width, `${visibleWidth(line)} > ${width}: ${line}`);
		}
	}
	const first = component.render(80);
	assert.equal(component.render(80), first);
	component.handleInput(DOWN);
	assert.notEqual(component.render(80), first);

	component.focused = true;
	component.handleInput(DOWN);
	component.handleInput(DOWN);
	component.handleInput(ENTER);
	for (const width of [4, 10, 20, 80]) {
		for (const line of component.render(width)) {
			assert.ok(visibleWidth(line) <= width, `${visibleWidth(line)} > ${width}: ${line}`);
		}
	}
});
