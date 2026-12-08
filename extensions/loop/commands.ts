/**
 * `/loop` command surface.
 *
 * One table drives the header usage, the argument completer, and argument
 * parsing, so a command cannot be registered without being documented or
 * completed. Pure and dependency-free so it can be unit-tested with
 * `node --test`.
 */

import { tokenize } from "./args.ts";

export type LoopVerb = "status" | "edit" | "approve" | "pause" | "resume" | "clear" | "start";

export interface LoopCommandRequest {
	verb: LoopVerb;
	request: string;
}

export interface LoopCompletion {
	value: string;
	label: string;
	description: string;
}

/** Subcommands accepted after `/loop`; everything else is request text. */
export const LOOP_COMMANDS: readonly LoopCompletion[] = [
	{ value: "status", label: "status", description: "show the current loop, or recent loops when idle" },
	{ value: "edit", label: "edit", description: "edit the contract as JSON" },
	{ value: "approve", label: "approve", description: "accept a ready-for-review loop" },
	{ value: "pause", label: "pause", description: "abort the run in flight and stop continuing" },
	{ value: "resume", label: "resume", description: "continue a paused or stopped loop and start a turn" },
	{ value: "clear", label: "clear", description: "remove the current loop" },
];

/** Flags accepted when starting a loop. */
export const LOOP_FLAGS: readonly LoopCompletion[] = [
	{ value: "--name", label: "--name", description: "name the loop" },
	{ value: "--check", label: "--check", description: 'add a check criterion (repeatable)' },
	{ value: "--max-turns", label: "--max-turns", description: "stop after N turns" },
	{ value: "--", label: "--", description: "treat the rest as request text" },
];

const SUBCOMMANDS = new Set<string>(LOOP_COMMANDS.map((command) => command.value));

export const LOOP_START_USAGE = '/loop <request> [--name n] [--check "cmd"]… [--max-turns N]';

export const LOOP_USAGE = [
	"Usage:",
	"  /loop                       show the current loop",
	"  /loop status                show the current loop (same as a bare /loop)",
	`  ${LOOP_START_USAGE}`,
	"  /loop edit                  edit { name, request, criteria } as JSON",
	"  /loop approve               accept a ready-for-review loop (terminal)",
	"  /loop pause                 abort the run in flight, then stop continuing",
	"  /loop resume                continue a paused, stopped, or review loop (starts a turn)",
	"  /loop clear                 remove the current loop",
].join("\n");

export function parseLoopArgs(args: string): LoopCommandRequest {
	const trimmed = args.trim();
	if (!trimmed) return { verb: "status", request: "" };
	const match = /^(\S+)/.exec(trimmed);
	const word = (match?.[1] ?? "").toLowerCase();
	const rest = trimmed.slice(match?.[1].length ?? 0).trim();
	// A subcommand is the whole argument: no loop verb accepts request text, so
	// `/loop pause the flaky test` is a request to create a loop, not a pause.
	if (rest === "" && SUBCOMMANDS.has(word)) return { verb: word as LoopVerb, request: "" };
	// `--` is the explicit escape for a request that happens to open with a verb.
	const escaped = trimmed.startsWith("-- ") ? trimmed.slice(3).trim() : trimmed;
	return { verb: "start", request: escaped };
}

/**
 * Complete the token being typed: subcommands only as the first token, flags
 * once the token begins with `-`, and nothing where the argument is free text
 * (`--name`, `--check`, `--max-turns`, or anything after `--`). Flags already
 * given are dropped, except `--check`, which is repeatable.
 */
export function loopArgumentCompletions(prefix: string): LoopCompletion[] | null {
	const tokens = tokenize(prefix);
	const afterSpace = prefix.endsWith(" ") || tokens.length === 0;
	const token = afterSpace ? "" : (tokens[tokens.length - 1] as string);
	const previous = afterSpace ? tokens[tokens.length - 1] : tokens[tokens.length - 2];

	// `--` ends flags: everything after it is request text.
	const escaped = tokens.indexOf("--");
	if (escaped !== -1 && escaped < tokens.length - (afterSpace ? 0 : 1)) return null;
	// These flags take free text; there is nothing honest to suggest.
	if (previous !== undefined && ["--name", "--check", "--max-turns"].includes(previous)) return null;

	if (token.startsWith("-")) {
		// Only flags finished before the token being typed count as used.
		const consumed = afterSpace ? tokens : tokens.slice(0, -1);
		const used = new Set(consumed.filter((entry) => entry.startsWith("--") && entry !== "--check" && entry !== "--"));
		const matches = LOOP_FLAGS.filter((flag) => !used.has(flag.value) && flag.value.startsWith(token));
		return matches.length > 0 ? [...matches] : null;
	}

	// A subcommand is only possible as the first token; later ones are request
	// text, where offering `status` would invent an argument.
	const firstToken = tokens.length === 0 || (tokens.length === 1 && !afterSpace);
	if (!firstToken) return null;
	const matches = LOOP_COMMANDS.filter((command) => command.value.startsWith(token));
	return matches.length > 0 ? [...matches] : null;
}
