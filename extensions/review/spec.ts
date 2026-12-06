/**
 * Review — spec assembly
 *
 * The reviewer is told what was asked, never what the author thought. That is a
 * split at the role boundary: the requester's words are context, while assistant
 * messages, tool calls, and their results are the authoring trail and stay out.
 * With the trail included, review degrades to quoting the author's own
 * justification back at the reader.
 *
 * Precedence, first match wins:
 *
 *   1. `--for <text|path>`        an explicit spec, no merging
 *   2. the loop contract          when a loop is active or ready for review
 *   3. the session's user messages task, refinements, corrections
 *   4. nothing                    the prompt says so instead of inventing intent
 *
 * A loop contract contributes its request and criterion text only:
 * `LoopContract` has no `met`, `approved`, `evidence`, or `lastCheck` field, so
 * the agent's own claims cannot reach the reviewer by construction.
 *
 * The session path drops harness commands and whole-message acknowledgements
 * (`yes`, `ok`, `lgtm`, …) from a fixed list — never fuzzy, so "yes, but keep the
 * exit code" survives — then keeps the first message and as many of the most
 * recent refinements as fit `MAX_SPEC_BYTES`. Refinements are where requirements
 * live, which is why the first message alone is not the default.
 */

export interface UserMessage {
	/** The message text as the human wrote it. */
	text: string;
}

export interface LoopContract {
	name?: string;
	/** Only `active` and `ready_for_review` loops contribute a spec. */
	status: string;
	request: string;
	criteria: Array<{ text: string; check?: string }>;
}

export type SpecSource = "explicit" | "loop" | "session" | "none";

export interface Spec {
	source: SpecSource;
	/** The body of the `What was asked` section; empty when there is no spec. */
	text: string;
	/** One-line provenance, e.g. `loop contract "fallback" (request + 4 criteria)`. */
	detail: string;
	/** Messages dropped to stay inside the cap. */
	elided: number;
}

export const MAX_SPEC_BYTES = 8 * 1024;

/** A loop only lends its contract while it is still the work in hand. */
export const LOOP_SPEC_STATUSES = new Set(["active", "ready_for_review"]);

/**
 * Whole-message acknowledgements. A fixed list on purpose: dropping a short
 * message because it *looks* like consent would eat requirements like "use tabs".
 */
export const ACKNOWLEDGEMENTS = new Set([
	"yes",
	"y",
	"yeah",
	"yep",
	"ok",
	"okay",
	"k",
	"sure",
	"go",
	"go ahead",
	"proceed",
	"continue",
	"carry on",
	"do it",
	"next",
	"lgtm",
	"sounds good",
	"looks good",
	"perfect",
	"great",
	"thanks",
	"thank you",
	"nice",
	"cool",
]);

export interface SpecInput {
	explicit?: string;
	loop?: LoopContract | null;
	messages?: UserMessage[];
	maxBytes?: number;
}

function byteLength(text: string): number {
	return Buffer.byteLength(text, "utf8");
}

/** A slash command addresses the harness, not the change. */
export function isHarnessCommand(text: string): boolean {
	return text.trimStart().startsWith("/");
}

export function isAcknowledgement(text: string): boolean {
	const normalized = text.trim().toLowerCase().replace(/[.!?…]+$/u, "").trim();
	return ACKNOWLEDGEMENTS.has(normalized);
}

/** Messages worth showing the reviewer, in the order they were written. */
export function selectMessages(messages: UserMessage[]): string[] {
	const kept: string[] = [];
	for (const message of messages) {
		const text = message.text.trim();
		if (!text || isHarnessCommand(text) || isAcknowledgement(text)) continue;
		kept.push(text);
	}
	return kept;
}

/** Every message is a bullet, so the prefix is part of the byte budget. */
const BULLET = "- ";

function renderMessages(kept: string[], elided: number): string {
	const bullets = kept.map((text) => `${BULLET}${text.split("\n").join("\n  ")}`);
	if (elided > 0) {
		const noun = elided === 1 ? "message" : "messages";
		const verb = elided === 1 ? "it may contain" : "they may contain";
		bullets.push(`- … ${elided} earlier ${noun} omitted; ${verb} requirements.`);
	}
	return bullets.join("\n");
}

function truncateToFit(text: string, maxBytes: number): string {
	const marker = " … [truncated]";
	let end = Math.min(text.length, maxBytes);
	// The bullet renders around the text, so leave room for its prefix.
	while (end > 0 && byteLength(`${BULLET}${text.slice(0, end)}${marker}`) > maxBytes) end -= 1;
	return `${text.slice(0, end).trimEnd()}${marker}`;
}

/** Keep the task statement and the latest refinements; elide the middle. */
export function fitMessages(texts: string[], maxBytes = MAX_SPEC_BYTES): { kept: string[]; elided: number } {
	if (texts.length === 0) return { kept: [], elided: 0 };
	if (byteLength(renderMessages(texts, 0)) <= maxBytes) return { kept: texts, elided: 0 };

	const first = texts[0] as string;
	const tail: string[] = [];
	let elided = texts.length - 1;
	for (let index = texts.length - 1; index > 0; index -= 1) {
		const candidate = [first, texts[index] as string, ...tail];
		const candidateElided = elided - 1;
		if (byteLength(renderMessages(candidate, candidateElided)) > maxBytes) break;
		tail.unshift(texts[index] as string);
		elided = candidateElided;
	}

	const kept = [first, ...tail];
	if (byteLength(renderMessages(kept, elided)) <= maxBytes) return { kept, elided };

	// One paste larger than the whole budget: keep a readable prefix, say so.
	return { kept: [truncateToFit(first, maxBytes)], elided: texts.length - 1 };
}

function renderLoopContract(loop: LoopContract): string {
	const criteria = loop.criteria.map((criterion, index) => {
		const check = criterion.check ? ` — check: \`${criterion.check}\`` : "";
		return `${index + 1}. ${criterion.text}${check}`;
	});
	const parts = [loop.request];
	if (criteria.length) parts.push(`Acceptance criteria:\n${criteria.join("\n")}`);
	return parts.join("\n\n");
}

function loopDetail(loop: LoopContract): string {
	const name = loop.name ? ` "${loop.name}"` : "";
	const count = loop.criteria.length;
	if (count === 0) return `loop contract${name} (request)`;
	return `loop contract${name} (request + ${count} ${count === 1 ? "criterion" : "criteria"})`;
}

/** Every source is capped, not just the session path: `--for` can name a 200 KB file. */
function capText(text: string, maxBytes: number): string {
	return byteLength(text) <= maxBytes ? text : truncateToFit(text, maxBytes);
}

export function assembleSpec(input: SpecInput): Spec {
	const maxBytes = input.maxBytes ?? MAX_SPEC_BYTES;

	const explicit = input.explicit?.trim();
	if (explicit) return { source: "explicit", text: capText(explicit, maxBytes), detail: "`--for`", elided: 0 };

	const loop = input.loop;
	if (loop && LOOP_SPEC_STATUSES.has(loop.status)) {
		return { source: "loop", text: capText(renderLoopContract(loop), maxBytes), detail: loopDetail(loop), elided: 0 };
	}

	const messages = selectMessages(input.messages ?? []);
	if (messages.length) {
		const { kept, elided } = fitMessages(messages, maxBytes);
		const noun = kept.length === 1 ? "message" : "messages";
		const omitted = elided > 0 ? `, ${elided} omitted` : "";
		return {
			source: "session",
			text: renderMessages(kept, elided),
			detail: `${kept.length} ${noun} from this session${omitted}`,
			elided,
		};
	}

	return { source: "none", text: "", detail: "none — no request was captured", elided: 0 };
}

/** The `What was asked` prompt section, including the honest empty case. */
export function renderSpec(spec: Spec): string {
	if (spec.source === "none") {
		return "## What was asked\n\nNo request was captured for this change. Review it on its own terms and say so in the verdict.";
	}
	return `## What was asked\n\n${spec.text}`;
}
