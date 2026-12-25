/**
 * Custom TUI component for asking one or more single-select questions.
 *
 * The component owns only presentation and answer state; it imports no Pi
 * extension or session types so it can be lifted into a shared UI module when
 * another extension needs the same interaction.
 */

import {
	Editor,
	type EditorTheme,
	type Focusable,
	Key,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
	type Component,
	type TUI,
} from "@earendil-works/pi-tui";

import type { Answer, Question, QuestionnaireResult } from "./spec.ts";

export interface QuestionTui {
	requestRender(): void;
	terminal?: { rows?: number };
}

export interface QuestionTheme {
	fg(color: string, text: string): string;
	bg(color: string, text: string): string;
}

export interface QuestionKeybindings {
	matches(data: string, binding: string): boolean;
}

export interface QuestionnaireComponent extends Component, Focusable {
	render(width: number): string[];
	handleInput(data: string): void;
	dispose?(): void;
}

type RenderOption = Question["options"][number] & { isOther?: boolean };

const OTHER_LABEL = "Other";
const OTHER_DESCRIPTION = "Type your own answer";

/** Build the interactive questionnaire component. */
export function createQuestionnaireComponent(
	questions: readonly Question[],
	tui: QuestionTui,
	theme: QuestionTheme,
	keybindings: QuestionKeybindings,
	done: (result: QuestionnaireResult) => void,
	signal?: AbortSignal,
): QuestionnaireComponent {
	const isMulti = questions.length > 1;
	const totalTabs = questions.length + 1;
	let currentTab = 0;
	let optionIndex = 0;
	let inputMode = false;
	let inputQuestionId: string | null = null;
	let focused = false;
	let finished = false;
	let cachedWidth: number | undefined;
	let cachedLines: string[] | undefined;
	const answers = new Map<string, Answer>();

	const editorTheme: EditorTheme = {
		borderColor: (s) => theme.fg("accent", s),
		selectList: {
			selectedPrefix: (t) => theme.fg("accent", t),
			selectedText: (t) => theme.fg("accent", t),
			description: (t) => theme.fg("muted", t),
			scrollInfo: (t) => theme.fg("dim", t),
			noMatch: (t) => theme.fg("warning", t),
		},
	};
	const editor = new Editor(tui as unknown as TUI, editorTheme);

	const invalidate = (): void => {
		cachedWidth = undefined;
		cachedLines = undefined;
	};

	const refresh = (): void => {
		invalidate();
		tui.requestRender();
	};

	const stopAbortListener = (): void => {
		signal?.removeEventListener("abort", onAbort);
	};

	function snapshot(cancelled: boolean, error?: string): QuestionnaireResult {
		const orderedAnswers = questions
			.map((question) => answers.get(question.id))
			.filter((answer): answer is Answer => answer !== undefined);
		return error === undefined
			? { questions: [...questions], answers: orderedAnswers, cancelled }
			: { questions: [...questions], answers: orderedAnswers, cancelled, error };
	}

	function finish(cancelled: boolean): void {
		if (finished) return;
		finished = true;
		stopAbortListener();
		done(snapshot(cancelled));
	}

	function onAbort(): void {
		finish(true);
	}

	if (signal?.aborted) {
		finished = true;
		done(snapshot(true));
	} else {
		signal?.addEventListener("abort", onAbort, { once: true });
	}

	function currentQuestion(): Question | undefined {
		return questions[currentTab];
	}

	function currentOptions(): RenderOption[] {
		const question = currentQuestion();
		if (!question) return [];
		const options: RenderOption[] = question.options.map((option) => ({ ...option }));
		if (question.allowOther) {
			options.push({ value: "__other__", label: OTHER_LABEL, description: OTHER_DESCRIPTION, isOther: true });
		}
		return options;
	}

	function allAnswered(): boolean {
		return questions.every((question) => answers.has(question.id));
	}

	function saveAnswer(questionId: string, value: string, label: string, wasCustom: boolean, index?: number): void {
		const answer: Answer = { id: questionId, value, label, wasCustom };
		if (index !== undefined) answer.index = index;
		answers.set(questionId, answer);
	}

	function advanceAfterAnswer(): void {
		if (!isMulti) {
			finish(false);
			return;
		}
		if (currentTab < questions.length - 1) {
			currentTab += 1;
		} else {
			currentTab = questions.length;
		}
		optionIndex = 0;
		refresh();
	}

	function enterInputMode(questionId: string): void {
		inputMode = true;
		inputQuestionId = questionId;
		editor.setText("");
		editor.focused = focused;
		refresh();
	}

	function leaveInputMode(): void {
		inputMode = false;
		inputQuestionId = null;
		editor.setText("");
		editor.focused = false;
		refresh();
	}

	editor.onSubmit = (value: string): void => {
		if (!inputQuestionId) return;
		const trimmed = value.trim();
		if (trimmed.length === 0) {
			leaveInputMode();
			return;
		}
		saveAnswer(inputQuestionId, trimmed, trimmed, true);
		inputMode = false;
		inputQuestionId = null;
		editor.setText("");
		editor.focused = false;
		advanceAfterAnswer();
	};

	function handleInput(data: string): void {
		if (finished) return;
		if (inputMode) {
			if (keybindings.matches(data, "tui.select.cancel")) {
				leaveInputMode();
				return;
			}
			editor.handleInput(data);
			refresh();
			return;
		}

		if (keybindings.matches(data, "tui.select.cancel")) {
			finish(true);
			return;
		}

		if (isMulti) {
			if (matchesKey(data, Key.tab) || matchesKey(data, Key.right)) {
				currentTab = (currentTab + 1) % totalTabs;
				optionIndex = 0;
				refresh();
				return;
			}
			if (matchesKey(data, Key.shift("tab")) || matchesKey(data, Key.left)) {
				currentTab = (currentTab - 1 + totalTabs) % totalTabs;
				optionIndex = 0;
				refresh();
				return;
			}
		}

		if (currentTab === questions.length) {
			if (keybindings.matches(data, "tui.select.confirm") && allAnswered()) {
				finish(false);
			}
			return;
		}

		const question = currentQuestion();
		const options = currentOptions();
		if (!question || options.length === 0) return;

		if (keybindings.matches(data, "tui.select.up")) {
			optionIndex = Math.max(0, optionIndex - 1);
			refresh();
			return;
		}
		if (keybindings.matches(data, "tui.select.down")) {
			optionIndex = Math.min(options.length - 1, optionIndex + 1);
			refresh();
			return;
		}
		if (keybindings.matches(data, "tui.select.confirm")) {
			const option = options[optionIndex];
			if (!option) return;
			if (option.isOther) {
				enterInputMode(question.id);
			} else {
				saveAnswer(question.id, option.value, option.label, false, optionIndex + 1);
				advanceAfterAnswer();
			}
		}
	}

	function render(width: number): string[] {
		if (cachedLines && cachedWidth === width) return cachedLines;
		const renderWidth = Math.max(1, Math.floor(width));
		const lines: string[] = [];

		function addWrappedWithPrefix(prefix: string, text: string): void {
			const prefixWidth = visibleWidth(prefix);
			if (prefixWidth >= renderWidth) {
				lines.push(truncateToWidth(prefix + text, renderWidth));
				return;
			}
			const wrapped = wrapTextWithAnsi(text, renderWidth - prefixWidth);
			const continuationPrefix = " ".repeat(prefixWidth);
			for (let index = 0; index < wrapped.length; index++) {
				lines.push(`${index === 0 ? prefix : continuationPrefix}${wrapped[index]}`);
			}
		}

		lines.push(theme.fg("accent", "─".repeat(renderWidth)));

		if (isMulti) {
			const tabs: string[] = ["← "];
			for (let index = 0; index < questions.length; index++) {
				const question = questions[index]!;
				const active = index === currentTab;
				const answered = answers.has(question.id);
				const box = answered ? "■" : "□";
				const color = answered ? "success" : "muted";
				const text = ` ${box} ${question.label} `;
				const styled = active
					? theme.bg("selectedBg", theme.fg("text", text))
					: theme.fg(color, text);
				tabs.push(`${styled} `);
			}
			const canSubmit = allAnswered();
			const submitText = " ✓ Submit ";
			const submitStyled =
				currentTab === questions.length
					? theme.bg("selectedBg", theme.fg("text", submitText))
					: theme.fg(canSubmit ? "success" : "dim", submitText);
			tabs.push(`${submitStyled} →`);
			addWrappedWithPrefix(" ", tabs.join(""));
			lines.push("");
		}

		function renderOptions(): void {
			const options = currentOptions();
			for (let index = 0; index < options.length; index++) {
				const option = options[index]!;
				const selected = index === optionIndex;
				const isOther = option.isOther === true;
				const prefix = selected ? theme.fg("accent", "> ") : "  ";
				const label = `${index + 1}. ${option.label}${isOther && inputMode ? " ✎" : ""}`;
				const color = selected || (isOther && inputMode) ? "accent" : "text";
				addWrappedWithPrefix(prefix, theme.fg(color, label));
				if (option.description) {
					addWrappedWithPrefix("     ", theme.fg("muted", option.description));
				}
			}
		}

		const question = currentQuestion();
		if (inputMode && question) {
			addWrappedWithPrefix(" ", theme.fg("text", question.prompt));
			lines.push("");
			renderOptions();
			lines.push("");
			addWrappedWithPrefix(" ", theme.fg("muted", "Your answer:"));
			for (const line of editor.render(Math.max(1, renderWidth - 2))) {
				lines.push(truncateToWidth(` ${line}`, renderWidth));
			}
			lines.push("");
			addWrappedWithPrefix(" ", theme.fg("dim", "Enter to submit • Esc to go back"));
		} else if (currentTab === questions.length) {
			addWrappedWithPrefix(" ", theme.fg("accent", theme.bg("selectedBg", theme.fg("text", "Ready to submit"))));
			lines.push("");
			for (const item of questions) {
				const answer = answers.get(item.id);
				const prefix = answer?.wasCustom ? "(wrote) " : "";
				const summary = `${theme.fg("muted", `${item.label}: `)}${theme.fg("text", prefix + (answer?.label ?? "unanswered"))}`;
				addWrappedWithPrefix(" ", summary);
			}
			lines.push("");
			if (allAnswered()) {
				addWrappedWithPrefix(" ", theme.fg("success", "Press Enter to submit"));
			} else {
				const missing = questions
					.filter((item) => !answers.has(item.id))
					.map((item) => item.label)
					.join(", ");
				addWrappedWithPrefix(" ", theme.fg("warning", `Unanswered: ${missing}`));
			}
		} else if (question) {
			addWrappedWithPrefix(" ", theme.fg("text", question.prompt));
			lines.push("");
			renderOptions();
		}

		lines.push("");
		if (!inputMode) {
			const help = isMulti
				? "Tab/←→ navigate • ↑↓ select • Enter confirm • Esc cancel"
				: "↑↓ navigate • Enter select • Esc cancel";
			addWrappedWithPrefix(" ", theme.fg("dim", help));
		}
		lines.push(theme.fg("accent", "─".repeat(renderWidth)));

		cachedWidth = width;
		cachedLines = lines;
		return lines;
	}

	const component: QuestionnaireComponent = {
		get focused(): boolean {
			return focused;
		},
		set focused(value: boolean) {
			focused = value;
			editor.focused = value && inputMode;
			invalidate();
		},
		render,
		handleInput,
		invalidate,
		dispose(): void {
			stopAbortListener();
			editor.focused = false;
		},
	};
	return component;
}
