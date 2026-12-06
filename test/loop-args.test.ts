import assert from "node:assert/strict";
import test from "node:test";

import { parseStartArgs, tokenize } from "../extensions/loop/args.ts";

test("tokenize splits on whitespace", () => {
	assert.deepEqual(tokenize("  fix   the   bug  "), ["fix", "the", "bug"]);
});

test("tokenize keeps quoted values together", () => {
	assert.deepEqual(tokenize('--check "npm test -- --run" -x'), ["--check", "npm test -- --run", "-x"]);
	assert.deepEqual(tokenize("--name 'two words'"), ["--name", "two words"]);
});

test("tokenize honors backslash escapes outside single quotes", () => {
	assert.deepEqual(tokenize('say "a \\"b\\" c"'), ["say", 'a "b" c']);
	assert.deepEqual(tokenize("back\\ slash"), ["back slash"]);
	assert.deepEqual(tokenize("'literal \\ backslash'"), ["literal \\ backslash"]);
});

test("tokenize rejects an unterminated quote", () => {
	assert.throws(() => tokenize('--check "npm test'), /unterminated quote/);
});

test("tokenize keeps empty quoted arguments", () => {
	assert.deepEqual(tokenize('a "" b'), ["a", "", "b"]);
});

test("parseStartArgs separates request from flags", () => {
	const args = parseStartArgs("fix the flaky test");
	assert.deepEqual(args, { request: "fix the flaky test", name: undefined, checks: [], maxTurns: undefined });
});

test("parseStartArgs accepts repeated and quoted --check values", () => {
	const args = parseStartArgs('fix it --check "npm test -- --run" --check "git diff --quiet"');
	assert.deepEqual(args.checks, ["npm test -- --run", "git diff --quiet"]);
	assert.equal(args.request, "fix it");
});

test("parseStartArgs accepts --flag=value", () => {
	const args = parseStartArgs('fix it --check="npm test" --name=flaky --max-turns=7');
	assert.deepEqual(args, { request: "fix it", name: "flaky", checks: ["npm test"], maxTurns: 7 });
});

test("parseStartArgs collects request words around flags", () => {
	const args = parseStartArgs("fix --name n the --max-turns 3 bug");
	assert.equal(args.request, "fix the bug");
});

test("parseStartArgs keeps --substring request text after --", () => {
	const args = parseStartArgs("-- --check is not a flag");
	assert.equal(args.request, "--check is not a flag");
	assert.deepEqual(args.checks, []);
});

test("parseStartArgs rejects unknown flags", () => {
	assert.throws(() => parseStartArgs("fix it --nope"), /unknown flag "--nope"/);
});

test("parseStartArgs rejects missing values", () => {
	assert.throws(() => parseStartArgs("fix it --check"), /missing value for --check/);
	assert.throws(() => parseStartArgs("fix it --check --name n"), /missing value for --check/);
	assert.throws(() => parseStartArgs("fix it --max-turns"), /missing value for --max-turns/);
});

test("parseStartArgs allows a leading dash through the = form", () => {
	assert.deepEqual(parseStartArgs("fix it --check=--weird").checks, ["--weird"]);
});

test("parseStartArgs validates max-turns", () => {
	assert.throws(() => parseStartArgs("fix it --max-turns 0"), /positive integer/);
	assert.throws(() => parseStartArgs("fix it --max-turns -1"), /positive integer/);
	assert.throws(() => parseStartArgs("fix it --max-turns 1.5"), /positive integer/);
});

test("parseStartArgs requires a request", () => {
	assert.throws(() => parseStartArgs(""), /usage: \/loop/);
	assert.throws(() => parseStartArgs('--check "npm test"'), /usage: \/loop/);
});

test("parseStartArgs rejects empty flag values", () => {
	assert.throws(() => parseStartArgs('--name "" fix it'), /--name must not be empty/);
	assert.throws(() => parseStartArgs('--check "" fix it'), /--check must not be empty/);
});
