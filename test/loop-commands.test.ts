import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
	LOOP_COMMANDS,
	LOOP_FLAGS,
	LOOP_USAGE,
	loopArgumentCompletions,
	parseLoopArgs,
} from "../extensions/loop/commands.ts";

const HEADER = (() => {
	const source = readFileSync(new URL("../extensions/loop/index.ts", import.meta.url), "utf8");
	const end = source.indexOf("*/");
	assert.ok(end > 0, "index.ts has no header comment");
	return source.slice(0, end);
})();

test("every /loop subcommand is documented in the header and usage", () => {
	for (const command of LOOP_COMMANDS) {
		assert.ok(HEADER.includes(`/loop ${command.value}`), `header does not document /loop ${command.value}`);
		assert.ok(LOOP_USAGE.includes(`/loop ${command.value}`), `usage does not document /loop ${command.value}`);
	}
});

test("every start flag is documented in the header and usage", () => {
	for (const flag of LOOP_FLAGS) {
		assert.ok(HEADER.includes(flag.value), `header does not document ${flag.value}`);
		assert.ok(LOOP_USAGE.includes(flag.value), `usage does not document ${flag.value}`);
	}
});

test("completions filter the token being typed", () => {
	assert.deepEqual(
		loopArgumentCompletions("")?.map((item) => item.value),
		LOOP_COMMANDS.map((item) => item.value),
	);
	assert.deepEqual(loopArgumentCompletions("pa")?.map((item) => item.value), ["pause"]);
	assert.deepEqual(loopArgumentCompletions("fix the suite --ch")?.map((item) => item.value), ["--check"]);
	assert.deepEqual(loopArgumentCompletions("--")?.map((item) => item.value), LOOP_FLAGS.map((item) => item.value));
	assert.equal(loopArgumentCompletions("zzz"), null);
});

test("parseLoopArgs recognizes verbs and keeps everything else as a request", () => {
	assert.deepEqual(parseLoopArgs(""), { verb: "status", request: "" });
	assert.deepEqual(parseLoopArgs("  STATUS "), { verb: "status", request: "" });
	assert.deepEqual(parseLoopArgs("pause"), { verb: "pause", request: "" });
	assert.deepEqual(parseLoopArgs("status show"), { verb: "status", request: "show" });
	assert.deepEqual(parseLoopArgs("fix the tests --check 'npm test'"), {
		verb: "start",
		request: "fix the tests --check 'npm test'",
	});
	assert.deepEqual(parseLoopArgs("APPROVE"), { verb: "approve", request: "" });
});
