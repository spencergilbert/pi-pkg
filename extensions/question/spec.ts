/**
 * Schema, validation, and answer formatting for the ask_user tool.
 *
 * Kept independent of the TUI component so the question UI can later be moved
 * to a shared module without carrying tool-specific types along with it.
 */

import { Type } from "typebox";

export interface QuestionOptionInput {
	value: string;
	label: string;
	description?: string;
}

export interface QuestionInput {
	id: string;
	label?: string;
	prompt: string;
	options: QuestionOptionInput[];
	allowOther?: boolean;
}

export interface QuestionOption {
	value: string;
	label: string;
	description?: string;
}

export interface Question {
	id: string;
	label: string;
	prompt: string;
	options: QuestionOption[];
	allowOther: boolean;
}

export interface Answer {
	id: string;
	value: string;
	label: string;
	wasCustom: boolean;
	index?: number;
}

export interface QuestionnaireResult {
	questions: Question[];
	answers: Answer[];
	cancelled: boolean;
	error?: string;
}

export const QuestionOptionSchema = Type.Object({
	value: Type.String({ description: "The value returned to the model when this option is selected" }),
	label: Type.String({ description: "Display label for the option" }),
	description: Type.Optional(Type.String({ description: "Optional description shown below the label" })),
});

export const QuestionSchema = Type.Object({
	id: Type.String({ description: "Unique identifier for this question, returned with its answer" }),
	label: Type.Optional(
		Type.String({
			description: "Short contextual label for the tab bar, e.g. 'Scope' (defaults to Q1, Q2)",
		}),
	),
	prompt: Type.String({ description: "The full question text shown to the user" }),
	options: Type.Array(QuestionOptionSchema, { description: "Single-select options to choose from" }),
	allowOther: Type.Optional(
		Type.Boolean({ description: "Allow a free-text Other response (default: true)" }),
	),
});

export const AskUserParams = Type.Object({
	questions: Type.Array(QuestionSchema, {
		description: "One or more questions to ask; multiple questions are shown as tabs with a Submit step",
	}),
});

export class QuestionValidationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "QuestionValidationError";
	}
}

function requireText(value: unknown, field: string): string {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new QuestionValidationError(`${field} must be a non-empty string.`);
	}
	return value.trim();
}

/** Validate the model's request and fill defaults before showing it. */
export function normalizeQuestions(input: readonly QuestionInput[]): Question[] {
	if (!Array.isArray(input) || input.length === 0) {
		throw new QuestionValidationError("At least one question is required.");
	}

	const seenIds = new Set<string>();
	return input.map((question, questionIndex) => {
		const prefix = `questions[${questionIndex}]`;
		const id = requireText(question.id, `${prefix}.id`);
		if (seenIds.has(id)) {
			throw new QuestionValidationError(`Question id "${id}" is used more than once.`);
		}
		seenIds.add(id);

		const prompt = requireText(question.prompt, `${prefix}.prompt`);
		const label = typeof question.label === "string" && question.label.trim().length > 0
			? question.label.trim()
			: `Q${questionIndex + 1}`;
		const optionInputs: readonly QuestionOptionInput[] | undefined = Array.isArray(question.options)
			? (question.options as readonly QuestionOptionInput[])
			: undefined;
		if (!optionInputs || optionInputs.length === 0) {
			throw new QuestionValidationError(`${prefix}.options must contain at least one option.`);
		}

		const seenValues = new Set<string>();
		const options: QuestionOption[] = optionInputs.map((option, optionIndex) => {
			const optionPrefix = `${prefix}.options[${optionIndex}]`;
			const value = requireText(option.value, `${optionPrefix}.value`);
			if (seenValues.has(value)) {
				throw new QuestionValidationError(
					`Option value "${value}" is used more than once in question "${id}".`,
				);
			}
			seenValues.add(value);
			const optionLabel = requireText(option.label, `${optionPrefix}.label`);
			const description =
				typeof option.description === "string" && option.description.trim().length > 0
					? option.description.trim()
					: undefined;
			return description === undefined
				? { value, label: optionLabel }
				: { value, label: optionLabel, description };
		});

		return {
			id,
			label,
			prompt,
			options,
			allowOther: question.allowOther !== false,
		};
	});
}

export function answerSummary(question: Question, answer: Answer | undefined): string {
	if (!answer) return `${question.label}: (unanswered)`;
	if (answer.wasCustom) return `${question.label}: user wrote: ${answer.label}`;
	const index = answer.index === undefined ? "" : `${answer.index}. `;
	const value = answer.value === answer.label ? "" : ` (value: ${answer.value})`;
	return `${question.label}: user selected: ${index}${answer.label}${value}`;
}

/** Format the model-facing text and details for a completed or cancelled prompt. */
export function questionnaireText(result: QuestionnaireResult): string {
	if (result.error) return `Error: ${result.error}`;
	if (result.cancelled) return "User cancelled the questionnaire.";
	return result.questions
		.map((question) => answerSummary(question, result.answers.find((answer) => answer.id === question.id)))
		.join("\n");
}
