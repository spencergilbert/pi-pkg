/**
 * Review — command arguments and spec inputs
 *
 * Everything the command handler needs to turn a session into a spec, kept out
 * of `index.ts` so it can be tested without an agent:
 *
 * - `parseReviewArgs` — `[ref] [--for <text|path>] [--model <spec>]
 *   [--thinking <level>] [--show-spec]`, tokenized with quote support so
 *   `--for "keep the exit codes"` is one value.
 * - `resolveForSpec` — `--for` names a file and wins only when that file
 *   actually reads; otherwise the value is the spec text. A newline means
 *   prose, not a path.
 * - `specSources` — the requester's messages from this branch plus the loop
 *   contract, when one is active or ready for review.
 *
 * The loop contract is read through `reduceLoopEntries` from `extensions/loop`
 * rather than re-derived here: status transitions arrive as `delta` entries, so
 * taking the last `set` entry would report `draft` for a running loop and
 * silently drop its contract. The dependency is one pure function, and the
 * adapter below is the only place `LoopState` becomes a `LoopContract` — which
 * is also where claims are dropped, since `LoopContract` has no `met`,
 * `approved`, or `evidence` field to put them in.
 */

import { reduceLoopEntries } from "../loop/state.ts";

import type { LoopContract, UserMessage } from "./spec.ts";

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** Completion item shape; structurally the editor's, so this module stays pure. */
export interface ReviewCompletion {
	value: string;
	label: string;
	description: string;
}

/** Every flag, in the order the usage block lists them. */
export const REVIEW_FLAGS: readonly ReviewCompletion[] = [
	{ value: "--for", label: "--for", description: "pin the spec to literal text or a file" },
	{ value: "--model", label: "--model", description: "review with another model (provider/id)" },
	{ value: "--thinking", label: "--thinking", description: "override the session thinking level" },
	{ value: "--timeout", label: "--timeout", description: "kill the reviewer after N minutes (default 20)" },
	{ value: "--since-last", label: "--since-last", description: "review the delta since the last completed review" },
	{ value: "--show-spec", label: "--show-spec", description: "print the spec and provenance, spawn nothing" },
	{ value: "--quiet", label: "--quiet", description: "report the findings without starting a turn" },
	{ value: "--help", label: "--help", description: "print the usage block" },
];

export const REVIEW_USAGE = [
	"Usage:",
	"  /review                     review since the trunk fork point",
	"  /review <ref>               review since a revision (a delta when it is the revision the last review printed)",
	"  /review --timeout <min>     kill the reviewer after N minutes (default 20)",
	"  /review --since-last        review the delta since the last completed review",
	'  /review --for "<text>"      pin the spec to literal text',
	"  /review --for <path>        pin the spec to a file",
	"  /review --model <spec>      review with another model",
	"  /review --thinking <level>  override the session's thinking level",
	"  /review --show-spec         print the spec and provenance, spawn nothing",
	"  /review --quiet             report the findings without starting a turn",
].join("\n");

const THINKING_COMPLETIONS: readonly ReviewCompletion[] = THINKING_LEVELS.map((level) => ({
	value: level,
	label: level,
	description: `thinking level ${level}`,
}));

/** The token being typed, and the one before it, with a trailing space handled. */
function tokensOf(prefix: string): { tokens: string[]; token: string; previous: string | undefined } {
	const tokens = tokenize(prefix);
	const afterSpace = prefix.endsWith(" ") || tokens.length === 0;
	return {
		tokens,
		token: afterSpace ? "" : (tokens[tokens.length - 1] as string),
		previous: afterSpace ? tokens[tokens.length - 1] : tokens[tokens.length - 2],
	};
}

/**
 * Argument completion for `/review`. Flags while a flag is being typed (or at an
 * empty token), thinking levels after `--thinking`, and nothing for a revision
 * or `--for` value — those are free text, and inventing candidates would be
 * worse than offering none.
 */
export function reviewArgumentCompletions(prefix: string): ReviewCompletion[] | null {
	const { tokens, token, previous } = tokensOf(prefix);
	const used = new Set(tokens.filter((entry) => entry.startsWith("--")));

	// A value position wins over the flag list: after `--thinking ` the useful
	// candidates are levels, not more flags.
	if (previous === "--thinking" && !token.startsWith("-")) {
		const items = THINKING_COMPLETIONS.filter((level) => level.value.startsWith(token));
		return items.length > 0 ? [...items] : null;
	}

	if (token.startsWith("-") || token === "") {
		const items = REVIEW_FLAGS.filter((flag) => !used.has(flag.value) && flag.value.startsWith(token));
		return items.length > 0 ? [...items] : null;
	}

	return null;
}

export type ThinkingLevelArg = (typeof THINKING_LEVELS)[number];

export interface ReviewArgs {
	/** Explicit baseline revision, if one was given. */
	ref?: string;
	/** Resolve the baseline from the last completed review in this session. */
	sinceLast: boolean;
	/** `--for` value before file resolution: spec text or a path. */
	forSpec?: string;
	model?: string;
	/** Wall-clock limit on the reviewer, in minutes; the default is 20. */
	timeoutMinutes?: number;
	thinking?: ThinkingLevelArg;
	showSpec: boolean;
	/** `--help`: print the usage block instead of reviewing. */
	help: boolean;
	/** Report the findings without starting a turn in the main session. */
	quiet: boolean;
	/** Set instead of throwing; the handler reports it and stops. */
	error?: string;
}

/** Split on whitespace, keeping quoted runs together. Unclosed quotes run to the end. */
export function tokenize(input: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let quote: '"' | "'" | null = null;
	let open = false;
	for (const character of input) {
		if (quote !== null) {
			if (character === quote) quote = null;
			else current += character;
			continue;
		}
		if (character === '"' || character === "'") {
			quote = character;
			open = true;
			continue;
		}
		if (/\s/.test(character)) {
			if (open) tokens.push(current);
			current = "";
			open = false;
			continue;
		}
		current += character;
		open = true;
	}
	if (open) tokens.push(current);
	return tokens;
}

export function parseReviewArgs(input: string): ReviewArgs {
	const tokens = tokenize(input);
	const args: ReviewArgs = { showSpec: false, quiet: false, sinceLast: false, help: false };
	const positionals: string[] = [];

	for (let index = 0; index < tokens.length; index += 1) {
		const token = tokens[index] as string;
		if (token === "--show-spec") {
			args.showSpec = true;
			continue;
		}
		if (token === "--quiet") {
			args.quiet = true;
			continue;
		}
		if (token === "--help") {
			args.help = true;
			continue;
		}
		if (token === "--timeout") {
			const value = tokens[index + 1];
			if (value === undefined) return { ...args, error: "--timeout needs a value" };
			index += 1;
			const parsed = Number(value);
			if (!Number.isInteger(parsed) || parsed <= 0) {
				return { ...args, error: `invalid --timeout ${JSON.stringify(value)}: use a positive integer of minutes` };
			}
			args.timeoutMinutes = parsed;
			continue;
		}
		if (token === "--since-last") {
			args.sinceLast = true;
			continue;
		}
		if (token === "--for" || token === "--model" || token === "--thinking") {
			const value = tokens[index + 1];
			if (value === undefined) return { ...args, error: `${token} needs a value` };
			index += 1;
			if (token === "--for") {
				if (!value.trim()) return { ...args, error: "--for needs a non-empty value" };
				args.forSpec = value;
			} else if (token === "--model") {
				if (!value.trim()) return { ...args, error: "--model needs a non-empty value" };
				args.model = value;
			} else if ((THINKING_LEVELS as readonly string[]).includes(value)) {
				args.thinking = value as ThinkingLevelArg;
			} else {
				return { ...args, error: `unknown thinking level ${JSON.stringify(value)}` };
			}
			continue;
		}
		if (token.startsWith("--")) {
			return { ...args, error: `unknown option ${JSON.stringify(token)}; /review --help lists them` };
		}
		positionals.push(token);
	}

	if (args.sinceLast && positionals.length > 0) {
		return { ...args, error: "--since-last and a revision are two baselines; pick one" };
	}
	if (positionals.length > 1) return { ...args, error: "review takes one revision" };
	const ref = positionals[0];
	if (ref !== undefined) args.ref = ref;
	return args;
}

/**
 * `--for` is a path when that file reads. A value with a newline is prose, and
 * a value that does not name a readable file is used literally, so a typo in a
 * path becomes a strange spec rather than a silent review of nothing.
 */
export async function resolveForSpec(
	value: string,
	readTextFile: (path: string) => Promise<string | null>,
): Promise<string> {
	const trimmed = value.trim();
	if (!trimmed) return "";
	if (!trimmed.includes("\n") && trimmed.length <= 1024) {
		const file = await readTextFile(trimmed);
		if (file !== null) return file.trim();
	}
	return trimmed;
}

export interface EntryLike {
	type: string;
	customType?: string;
	data?: unknown;
	message?: unknown;
}

function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const part of content) {
		if (!part || typeof part !== "object") continue;
		const typed = part as { type?: unknown; text?: unknown };
		if (typed.type !== "text") continue;
		if (typeof typed.text === "string") parts.push(typed.text);
	}
	return parts.join("\n");
}

/** The human's messages on this branch, in order. Assistant turns are the trail. */
export function messagesFrom(branch: readonly EntryLike[]): UserMessage[] {
	const messages: UserMessage[] = [];
	for (const entry of branch) {
		if (entry.type !== "message") continue;
		const message = entry.message as { role?: unknown; content?: unknown } | undefined;
		if (!message || message.role !== "user") continue;
		const text = messageText(message.content);
		if (text.trim()) messages.push({ text });
	}
	return messages;
}

/** The current loop's contract, claims stripped. Null when there is no current loop. */
export function loopContractFrom(branch: readonly EntryLike[]): LoopContract | null {
	let loop: ReturnType<typeof reduceLoopEntries>;
	try {
		loop = reduceLoopEntries(branch);
	} catch {
		// A malformed entry is not a reason to refuse a review.
		return null;
	}
	if (!loop) return null;
	return {
		name: loop.name,
		status: loop.status,
		request: loop.request,
		criteria: loop.criteria.map((criterion) =>
			criterion.check ? { text: criterion.text, check: criterion.check } : { text: criterion.text },
		),
	};
}

export interface SpecSources {
	messages: UserMessage[];
	loop: LoopContract | null;
}

/** Both spec inputs from one branch, so `assembleSpec` can apply the ladder. */
export function specSources(branch: readonly EntryLike[]): SpecSources {
	return { messages: messagesFrom(branch), loop: loopContractFrom(branch) };
}
