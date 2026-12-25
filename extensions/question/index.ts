/**
 * Question extension — structured ask_user tool
 *
 * Usage:
 *   The model calls `ask_user` in an interactive TUI session when it needs a
 *   decision from the user. One or more single-select questions are shown with
 *   option descriptions and a free-text Other choice; multiple questions use
 *   tabs and a Submit step. Answers return as structured tool details.
 *
 * `ask_user` is model-only: there is no slash command or keybinding. It is
 * sequential so it never races another tool call for the TUI's input focus,
 * requires TUI mode, and is stripped from subagent children.
 *
 * See README.md for usage and credits.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

import {
	AskUserParams,
	normalizeQuestions,
	QuestionValidationError,
	questionnaireText,
	type Question,
	type QuestionnaireResult,
	type QuestionInput,
} from "./spec.ts";
import { createQuestionnaireComponent } from "./ui.ts";

function emptyResult(questions: Question[], error: string): QuestionnaireResult {
	return { questions, answers: [], cancelled: true, error };
}

export default function questionExtension(pi: ExtensionAPI) {
	pi.registerTool({
		name: "ask_user",
		label: "Ask User",
		description:
			"Ask the user one or more clarifying questions with selectable options and an optional free-text Other response. Use only when a decision cannot be resolved from the repository or available tools and is needed to proceed; do not use it for routine confirmations or questions you can answer yourself. Each question is single-select and answers return in question order. Only available in interactive TUI sessions.",
		promptSnippet: "Ask the user structured clarifying questions",
		promptGuidelines: [
			"Use ask_user sparingly for genuine ambiguity or high-impact choices; prefer acting on reasonable assumptions when the decision is low-risk or discoverable from the repository.",
			"Provide concise prompts, option labels and descriptions, and always keep the free-text Other path available.",
		],
		parameters: AskUserParams,
		exposure: "model-only",
		executionMode: "sequential",
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			let questions: Question[];
			try {
				questions = normalizeQuestions(params.questions as readonly QuestionInput[]);
			} catch (error) {
				const message = error instanceof QuestionValidationError ? error.message : "Invalid questions.";
				const details = emptyResult([], message);
				return {
					content: [{ type: "text", text: `Error: ${message}` }],
					details,
					isError: true,
				};
			}

			if (ctx.mode !== "tui") {
				const message = "ask_user is only available in interactive TUI sessions.";
				const details = emptyResult(questions, message);
				return {
					content: [{ type: "text", text: `Error: ${message}` }],
					details,
					isError: true,
				};
			}

			if (signal?.aborted) {
				const details: QuestionnaireResult = { questions, answers: [], cancelled: true };
				return {
					content: [{ type: "text", text: questionnaireText(details) }],
					details,
				};
			}

			const details = await ctx.ui.custom<QuestionnaireResult>(
				(tui, theme, keybindings, done) =>
					createQuestionnaireComponent(questions, tui, theme, keybindings, done, signal),
				{
					blocked: {
						kind: "question",
						message: questions[0]?.prompt ?? "Waiting for your answer",
					},
				},
			);

			return {
				content: [{ type: "text", text: questionnaireText(details) }],
				details,
			};
		},
		renderCall(args, theme) {
			const questions = Array.isArray(args.questions) ? args.questions : [];
			const labels = questions
				.map((question, index) => question?.label || `Q${index + 1}`)
				.join(", ");
			const count = questions.length;
			const header =
				theme.fg("toolTitle", theme.bold("ask_user ")) +
				theme.fg("muted", `${count} question${count === 1 ? "" : "s"}`) +
				(labels ? theme.fg("dim", ` (${labels})`) : "");
			return new Text(header, 0, 0);
		},
		renderResult(result, _options, theme) {
			const details = result.details as QuestionnaireResult | undefined;
			if (!details) {
				const text = result.content[0];
				return new Text(text?.type === "text" ? text.text : "", 0, 0);
			}
			if (details.error) {
				return new Text(theme.fg("error", details.error), 0, 0);
			}
			if (details.cancelled) {
				return new Text(theme.fg("warning", "Cancelled"), 0, 0);
			}
			const lines = details.questions.map((question) => {
				const answer = details.answers.find((item) => item.id === question.id);
				if (!answer) {
					return `${theme.fg("warning", "? ")}${theme.fg("accent", question.label)}: ${theme.fg("dim", "unanswered")}`;
				}
				if (answer.wasCustom) {
					return `${theme.fg("success", "✓ ")}${theme.fg("accent", question.label)}: ${theme.fg("muted", "(wrote) ")}${answer.label}`;
				}
				const display = answer.index === undefined ? answer.label : `${answer.index}. ${answer.label}`;
				return `${theme.fg("success", "✓ ")}${theme.fg("accent", question.label)}: ${display}`;
			});
			return new Text(lines.join("\n"), 0, 0);
		},
	});
}
