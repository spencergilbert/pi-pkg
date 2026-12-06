/**
 * `/loop` argument parsing.
 *
 * Pure and dependency-free so it can be unit-tested with `node --test`.
 *
 *   /loop <request> [--name n] [--check "cmd"]… [--max-turns N]
 *
 * Tokens are split shell-style: single quotes are literal, double quotes allow
 * backslash escapes, and `--` ends flag parsing. Unknown `--flags` are errors
 * rather than request text, so typos fail loudly.
 */

export interface StartArgs {
	request: string;
	name?: string;
	checks: string[];
	maxTurns?: number;
}

const FLAGS_WITH_VALUE = new Set(["--name", "--check", "--max-turns"]);

/** Shell-like tokenizer: handles quotes and backslash escapes. */
export function tokenize(input: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let quote: '"' | "'" | null = null;
	let escaped = false;
	let started = false;

	const flush = () => {
		if (!started) return;
		tokens.push(current);
		current = "";
		started = false;
	};

	for (const char of input) {
		if (escaped) {
			current += char;
			escaped = false;
			started = true;
			continue;
		}
		if (char === "\\" && quote !== "'") {
			escaped = true;
			started = true;
			continue;
		}
		if (quote) {
			if (char === quote) {
				quote = null;
			} else {
				current += char;
				started = true;
			}
			continue;
		}
		if (char === '"' || char === "'") {
			quote = char;
			started = true;
			continue;
		}
		if (/\s/.test(char)) {
			flush();
			continue;
		}
		current += char;
		started = true;
	}

	if (quote) throw new Error("unterminated quote in loop arguments");
	if (escaped) current += "\\";
	flush();
	return tokens;
}

function parseMaxTurns(value: string): number {
	if (!/^\d+$/.test(value.trim())) {
		throw new Error(`invalid --max-turns ${JSON.stringify(value)}: use a positive integer`);
	}
	const parsed = Number(value);
	if (!Number.isInteger(parsed) || parsed <= 0) {
		throw new Error(`invalid --max-turns ${JSON.stringify(value)}: use a positive integer`);
	}
	return parsed;
}

/** Throws on invalid flags or a missing request. */
export function parseStartArgs(input: string): StartArgs {
	const tokens = tokenize(input);
	const requestWords: string[] = [];
	const checks: string[] = [];
	let name: string | undefined;
	let maxTurns: number | undefined;
	let flagsEnded = false;

	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (flagsEnded || !token.startsWith("--")) {
			requestWords.push(token);
			continue;
		}
		if (token === "--") {
			flagsEnded = true;
			continue;
		}
		const equals = token.indexOf("=");
		const flag = equals === -1 ? token : token.slice(0, equals);
		let value = equals === -1 ? undefined : token.slice(equals + 1);
		if (!FLAGS_WITH_VALUE.has(flag)) {
			throw new Error(`unknown flag ${JSON.stringify(flag)}; usage: /loop <request> [--name n] [--check "cmd"]… [--max-turns N]`);
		}
		if (value === undefined) {
			const next = tokens[i + 1];
			if (next === undefined || (next.startsWith("--") && next !== "--")) {
				throw new Error(`missing value for ${flag}`);
			}
			value = next;
			i += 1;
		}
		switch (flag) {
			case "--name": {
				const trimmed = value.trim();
				if (!trimmed) throw new Error("--name must not be empty");
				name = trimmed;
				break;
			}
			case "--check": {
				const trimmed = value.trim();
				if (!trimmed) throw new Error("--check must not be empty");
				checks.push(trimmed);
				break;
			}
			case "--max-turns":
				maxTurns = parseMaxTurns(value);
				break;
		}
	}

	const request = requestWords.join(" ").trim();
	if (!request) {
		throw new Error('usage: /loop <request> [--name n] [--check "cmd"]… [--max-turns N]');
	}
	return { request, name, checks, maxTurns };
}
