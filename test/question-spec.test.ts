import assert from "node:assert/strict";
import test from "node:test";

import {
	answerSummary,
	normalizeQuestions,
	QuestionValidationError,
	questionnaireText,
	type Question,
	type QuestionnaireResult,
} from "../extensions/question/spec.ts";

const sampleQuestion = {
	id: "scope",
	label: "Scope",
	prompt: "Which scope?",
	options: [
		{ value: "keep", label: "Keep existing", description: "Only touch the new part" },
		{ value: "replace", label: "Replace all" },
	],
};

test("normalizes questions with default labels and allowOther", () => {
	const questions = normalizeQuestions([
		{
			id: " scope ",
			label: "  ",
			prompt: " Which scope? ",
			options: [
				{ value: " keep ", label: " Keep existing ", description: " Only touch the new part " },
				{ value: "replace", label: "Replace all", description: "  " },
			],
		},
		{
			id: "mode",
			prompt: "Which mode?",
			options: [{ value: "fast", label: "Fast" }],
			allowOther: false,
		},
	]);

	assert.deepEqual(questions, [
		{
			id: "scope",
			label: "Q1",
			prompt: "Which scope?",
			options: [
				{ value: "keep", label: "Keep existing", description: "Only touch the new part" },
				{ value: "replace", label: "Replace all" },
			],
			allowOther: true,
		},
		{
			id: "mode",
			label: "Q2",
			prompt: "Which mode?",
			options: [{ value: "fast", label: "Fast" }],
			allowOther: false,
		},
	]);
});

test("rejects empty, duplicate, and incomplete questions", () => {
	assert.throws(() => normalizeQuestions([]), QuestionValidationError);
	assert.throws(
		() => normalizeQuestions([{ ...sampleQuestion, id: " " }]),
		/question ids|id must be a non-empty/i,
	);
	assert.throws(
		() =>
			normalizeQuestions([
				sampleQuestion,
				{ ...sampleQuestion, prompt: "Another?" },
			]),
		/used more than once/,
	);
	assert.throws(
		() => normalizeQuestions([{ ...sampleQuestion, prompt: "  " }]),
		/prompt must be a non-empty/,
	);
	assert.throws(
		() => normalizeQuestions([{ ...sampleQuestion, options: [] }]),
		/at least one option/,
	);
	assert.throws(
		() =>
			normalizeQuestions([
				{
					...sampleQuestion,
					options: [
						{ value: "same", label: "One" },
						{ value: "same", label: "Two" },
					],
				},
			]),
		/used more than once/,
	);
	assert.throws(
		() =>
			normalizeQuestions([
				{ ...sampleQuestion, options: [{ value: "yes", label: " " }] },
			]),
		/label must be a non-empty/,
	);
});

test("formats selected, custom, unanswered, cancelled, and error answers", () => {
	const question = normalizeQuestions([sampleQuestion])[0] as Question;
	assert.equal(
		answerSummary(question, {
			id: "scope",
			value: "keep",
			label: "Keep existing",
			wasCustom: false,
			index: 1,
		}),
		"Scope: user selected: 1. Keep existing (value: keep)",
	);
	assert.equal(
		answerSummary(question, {
			id: "scope",
			value: "only this file",
			label: "only this file",
			wasCustom: true,
		}),
		"Scope: user wrote: only this file",
	);
	assert.equal(answerSummary(question, undefined), "Scope: (unanswered)");

	const result: QuestionnaireResult = {
		questions: [question],
		answers: [{ id: "scope", value: "replace", label: "Replace all", wasCustom: false, index: 2 }],
		cancelled: false,
	};
	assert.equal(questionnaireText(result), "Scope: user selected: 2. Replace all (value: replace)");
	assert.equal(
		questionnaireText({ ...result, answers: [], cancelled: true }),
		"User cancelled the questionnaire.",
	);
	assert.equal(
		questionnaireText({ ...result, answers: [], cancelled: true, error: "bad input" }),
		"Error: bad input",
	);
});
