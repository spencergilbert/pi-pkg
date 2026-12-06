/**
 * Notify extension
 *
 * Sends a native terminal notification via OSC 777 when Pi settles and is
 * waiting for input, so a long run can be left unattended. Works in Ghostty,
 * iTerm2, WezTerm, and rxvt-unicode.
 *
 * The notification identifies the session and what the run concluded: the
 * title is the session's `/name` (or the working directory's basename), and
 * the body is a one-line snippet of the final response — Markdown emphasis,
 * code ticks, and headings stripped. When the run produced no text the prompt
 * it answered stands in, or "Ready for input" when there is none; when a
 * provider error survived Pi's retries, that error is reported instead.
 * Notifications are skipped for aborted runs (Escape) and for turns shorter
 * than `MIN_RUN_MS`, which you were watching anyway.
 *
 * Only TUI mode notifies. In `print`, `json`, and `rpc` modes stdout carries
 * command output or protocol records, and an escape sequence there corrupts
 * the stream. OSC 777 is likewise the only protocol emitted: kitty and Windows
 * Terminal need OSC 99 and PowerShell toasts.
 *
 * Pi's own OSC 7501 program status (1.1.0+) reports state to terminals that
 * support that protocol; Ghostty does not, so this stays the only thing that
 * raises a notification here.
 *
 * Derived from [mitsuhiko/agent-stuff
 * `extensions/notify.ts`](https://github.com/mitsuhiko/agent-stuff/blob/main/extensions/notify.ts)
 * (Apache-2.0) — simplified to OSC 777 only; also mirrored in pi's examples.
 */

import { basename } from "node:path";

import type { AssistantMessage, UserMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";

/** Turns shorter than this were watched live; stay quiet. Set to 0 to always notify. */
const MIN_RUN_MS = 10_000;
const MAX_TITLE_CHARS = 48;
/** A final response earns more room than the prompt it stands in for. GNOME clips past ~2 lines. */
const MAX_RESULT_CHARS = 80;
const MAX_PROMPT_CHARS = 56;

interface Prompt {
	text: string;
	at: number;
}

export function singleLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

export function truncate(text: string, max: number): string {
	if (text.length <= max) return text;
	const cut = text.slice(0, max - 1).trimEnd();
	const lastSpace = cut.lastIndexOf(" ");
	// Break on a word unless that would throw away most of the budget.
	return `${(lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

/** OSC 777 is `ESC ] 777 ; notify ; title ; body BEL`: semicolons and control bytes break it. */
export function sanitize(text: string): string {
	return text
		.replace(/[\x00-\x1f\x7f]/g, " ")
		.replace(/;/g, ",")
		.replace(/\s+/g, " ")
		.trim();
}

/** Assistant replies arrive as Markdown; a notification body is one plain line. */
export function stripMarkdown(text: string): string {
	return singleLine(
		text
			.replace(/```[a-z]*\n?/gi, " ")
			.replace(/`/g, "")
			.replace(/\*\*|__/g, "")
			.replace(/^#{1,6}\s+/gm, ""),
	);
}

export function userText(content: UserMessage["content"]): string {
	if (typeof content === "string") return singleLine(content);
	return singleLine(
		content
			.map((part) => (part.type === "text" ? (part.text ?? "") : part.type === "image" ? "(image)" : ""))
			.join(" "),
	);
}

/** The prompt this turn answered — the newest user message on the active branch. */
function lastPrompt(branch: SessionEntry[]): Prompt | undefined {
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type !== "message" || entry.message.role !== "user") continue;
		const at = Date.parse(entry.timestamp);
		if (!Number.isFinite(at)) return undefined;
		return { text: userText(entry.message.content), at };
	}
	return undefined;
}

/** The newest assistant message; its stop reason decides whether to report an error. */
function lastAssistant(branch: SessionEntry[]): AssistantMessage | undefined {
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type === "message" && entry.message.role === "assistant") return entry.message;
	}
	return undefined;
}

/** The final response's text; absent for a tool-only or failed assistant message. */
export function assistantText(message: AssistantMessage | undefined): string | undefined {
	if (message?.stopReason === "error") return undefined;
	const text = message?.content.map((part) => (part.type === "text" ? part.text : "")).join(" ");
	return stripMarkdown(text ?? "") || undefined;
}

/** The OSC 777 sequence itself, separated so its shape can be tested. */
export function oscSequence(title: string, body: string): string {
	return `\x1b]777;notify;${sanitize(title)};${sanitize(body)}\x07`;
}

function notify(title: string, body: string): void {
	const sequence = oscSequence(title, body);
	try {
		process.stdout.write(sequence);
	} catch {
		// Best effort: a closed stdout must not fail the settle handler.
	}
}

export default function (pi: ExtensionAPI) {
	// `agent_end` fires after each low-level run, so it can notify while Pi is
	// still retrying, compacting, or working through queued follow-ups.
	// `agent_settled` is the final, notification-only boundary.
	pi.on("agent_settled", (event, ctx) => {
		if (ctx.mode !== "tui" || event.aborted) return;

		const branch = ctx.sessionManager.getBranch();
		const prompt = lastPrompt(branch);
		// The prompt's timestamp still gates on run length; nothing else needs it.
		if (prompt !== undefined && Date.now() - prompt.at < MIN_RUN_MS) return;

		const last = lastAssistant(branch);
		const failure = last?.stopReason === "error" ? singleLine(last.errorMessage ?? "run failed") : undefined;
		const result = assistantText(last);
		const body = truncate(
			failure !== undefined ? `error: ${failure}` : (result ?? (prompt?.text || "Ready for input")),
			failure === undefined && result === undefined ? MAX_PROMPT_CHARS : MAX_RESULT_CHARS,
		);
		const title = ctx.sessionManager.getSessionName() ?? basename(ctx.cwd);

		notify(truncate(title, MAX_TITLE_CHARS), body);
	});
}
