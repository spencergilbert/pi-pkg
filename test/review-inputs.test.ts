import assert from "node:assert/strict";
import test from "node:test";

import {
	loopContractFrom,
	messagesFrom,
	parseReviewArgs,
	REVIEW_FLAGS,
	resolveForSpec,
	reviewArgumentCompletions,
	specSources,
	THINKING_LEVELS,
	tokenize,
} from "../extensions/review/inputs.ts";

test("tokenize keeps quoted runs together", () => {
	assert.deepEqual(tokenize("main"), ["main"]);
	assert.deepEqual(tokenize("--for \"keep the exit codes\" main"), ["--for", "keep the exit codes", "main"]);
	assert.deepEqual(tokenize("--for 'single quoted'"), ["--for", "single quoted"]);
	assert.deepEqual(tokenize("  spaced   out  "), ["spaced", "out"]);
	assert.deepEqual(tokenize(""), []);
	assert.deepEqual(tokenize("--for \"unclosed"), ["--for", "unclosed"]);
	assert.deepEqual(tokenize('""'), [""]);
});

test("no arguments means the default baseline", () => {
	assert.deepEqual(parseReviewArgs(""), { showSpec: false, quiet: false, sinceLast: false, help: false });
	assert.deepEqual(parseReviewArgs("   "), { showSpec: false, quiet: false, sinceLast: false, help: false });
});

test("a positional revision becomes the baseline", () => {
	assert.deepEqual(parseReviewArgs("main"), { showSpec: false, quiet: false, sinceLast: false, help: false, ref: "main" });
	assert.deepEqual(parseReviewArgs("4d78845e --show-spec"), { showSpec: true, quiet: false, sinceLast: false, help: false, ref: "4d78845e" });
});

test("--for takes text or a path, and refuses an empty value", () => {
	assert.deepEqual(parseReviewArgs('--for "keep exit codes"'), { showSpec: false, quiet: false, sinceLast: false, help: false, forSpec: "keep exit codes" });
	assert.deepEqual(parseReviewArgs("--for ticket.md"), { showSpec: false, quiet: false, sinceLast: false, help: false, forSpec: "ticket.md" });
	const empty = parseReviewArgs('--for ""');
	assert.equal(empty.error, "--for needs a non-empty value");
});

test("--quiet suppresses the follow-up turn", () => {
	assert.deepEqual(parseReviewArgs("--quiet main"), { showSpec: false, quiet: true, sinceLast: false, help: false, ref: "main" });
});

test("--model and --thinking are parsed and validated", () => {
	assert.deepEqual(parseReviewArgs("--model anthropic/claude --thinking high"), {
		showSpec: false,
		quiet: false,
		sinceLast: false,
		help: false,
		model: "anthropic/claude",
		thinking: "high",
	});
	const bad = parseReviewArgs("--thinking very");
	assert.match(bad.error ?? "", /unknown thinking level "very"/);
	assert.match(parseReviewArgs("--model").error ?? "", /--model needs a value/);
});

test("unknown options and extra revisions are rejected", () => {
	assert.match(parseReviewArgs("--json").error ?? "", /unknown option "--json"/);
	assert.match(parseReviewArgs("main other").error ?? "", /review takes one revision/);
});

test("--for reads a file when it is one, and is literal otherwise", async () => {
	const files: Record<string, string> = { "ticket.md": "From the ticket: keep exit codes.\n" };
	const read = async (path: string) => files[path] ?? null;

	assert.equal(await resolveForSpec("ticket.md", read), "From the ticket: keep exit codes.");
	assert.equal(await resolveForSpec("not-a-file.md", read), "not-a-file.md");
	assert.equal(await resolveForSpec("keep the exit codes", read), "keep the exit codes");
	assert.equal(await resolveForSpec("line one\nline two", read), "line one\nline two");
});

function entries(...values: unknown[]): { type: string; customType?: string; data?: unknown; message?: unknown }[] {
	return values as never;
}

test("messagesFrom keeps the human's turns, in order, from both content shapes", () => {
	const branch = entries(
		{ type: "message", message: { role: "user", content: "Add a git fallback." } },
		{ type: "message", message: { role: "assistant", content: "On it." } },
		{ type: "message", message: { role: "user", content: [{ type: "text", text: "And keep it tested." }] } },
		{ type: "message", message: { role: "user", content: [{ type: "image", data: "…" }] } },
		{ type: "custom", customType: "loop", data: {} },
	);
	assert.deepEqual(messagesFrom(branch), [{ text: "Add a git fallback." }, { text: "And keep it tested." }]);
});

test("the loop contract is mapped without its claims", () => {
	const branch = entries({
		type: "custom",
		customType: "loop",
		data: {
			version: 1,
			action: "set",
			loopId: "loop-1",
			loop: {
				id: "loop-1",
				name: "fallback",
				request: "Add a git fallback to checkpoint",
				status: "active",
				criteria: [
					{ id: "c1", text: "the git path is covered", kind: "check", check: "npm test", met: true, evidence: "ran it" },
					{ id: "c2", text: "no regressions", kind: "judged", met: false, approved: false },
				],
			},
		},
	});
	const contract = loopContractFrom(branch);
	assert.ok(contract);
	assert.equal(contract.status, "active");
	assert.equal(contract.name, "fallback");
	assert.deepEqual(contract.criteria, [
		{ text: "the git path is covered", check: "npm test" },
		{ text: "no regressions" },
	]);
});

test("a cleared loop contributes no contract", () => {
	const set = {
		type: "custom",
		customType: "loop",
		data: { version: 1, action: "set", loopId: "loop-1", loop: { id: "loop-1", request: "old", status: "active" } },
	};
	const clear = { type: "custom", customType: "loop", data: { version: 1, action: "clear", loopId: "loop-1" } };
	assert.equal(loopContractFrom(entries(set, clear)), null);
	assert.ok(loopContractFrom(entries(set)));
});

test("a malformed loop entry does not take the review down with it", () => {
	const branch = entries({ type: "custom", customType: "loop", data: { action: "set", loop: "not an object" } });
	assert.equal(loopContractFrom(branch), null);
	assert.deepEqual(specSources(branch), { messages: [], loop: null });
});

test("--since-last is a baseline on its own", () => {
	assert.deepEqual(parseReviewArgs("--since-last"), { showSpec: false, quiet: false, sinceLast: true, help: false });
	assert.match(parseReviewArgs("--since-last main").error ?? "", /two baselines/);
	assert.deepEqual(parseReviewArgs("--since-last --quiet"), { showSpec: false, quiet: true, sinceLast: true, help: false });
});

test("--help is parsed and needs nothing else", () => {
	assert.deepEqual(parseReviewArgs("--help"), { showSpec: false, quiet: false, sinceLast: false, help: true });
	assert.deepEqual(parseReviewArgs("--help --quiet"), { showSpec: false, quiet: true, sinceLast: false, help: true });
	assert.match(parseReviewArgs("--nope").error ?? "", /--help lists them/);
});

test("completion offers flags, drops the ones already given, and knows thinking levels", () => {
	const values = (items: ReturnType<typeof reviewArgumentCompletions>) => (items ?? []).map((item) => item.value);

	assert.deepEqual(values(reviewArgumentCompletions("")), REVIEW_FLAGS.map((flag) => flag.value));
	assert.deepEqual(values(reviewArgumentCompletions("--s")), ["--since-last", "--show-spec"]);
	assert.deepEqual(values(reviewArgumentCompletions("--since-last ")), [
		"--for",
		"--model",
		"--thinking",
		"--timeout",
		"--show-spec",
		"--quiet",
		"--help",
	]);
	assert.deepEqual(values(reviewArgumentCompletions("--since-last --thinking ")), THINKING_LEVELS.map(String));
	assert.deepEqual(values(reviewArgumentCompletions("--thinking hi")), ["high"]);
});

test("free-text arguments get no invented candidates", () => {
	assert.equal(reviewArgumentCompletions("main"), null);
	assert.equal(reviewArgumentCompletions("--for ticket"), null);
	assert.equal(reviewArgumentCompletions("--model anth"), null);
	assert.equal(reviewArgumentCompletions("--zzz"), null);
});

test("--timeout takes positive whole minutes", () => {
	assert.equal(parseReviewArgs("--timeout 5").timeoutMinutes, 5);
	for (const bad of ["0", "-2", "1.5", "soon"]) {
		assert.match(parseReviewArgs(`--timeout ${bad}`).error ?? "", /use a positive integer of minutes/, bad);
	}
	assert.match(parseReviewArgs("--timeout").error ?? "", /--timeout needs a value/);
});
