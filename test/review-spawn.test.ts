import assert from "node:assert/strict";
import test from "node:test";

import { spawnReviewer } from "../extensions/review/index.ts";

/**
 * The only production code in the review path with no test: a real child, a
 * real pipe, and the three ways a child ends — exit code, kill signal, and a
 * spawn that never starts. `node -e` keeps it self-contained.
 */
function child(script: string, signal: AbortSignal): ReturnType<typeof spawnReviewer> {
	return spawnReviewer(process.execPath, ["-e", script], { cwd: process.cwd(), signal });
}

async function types(spawned: ReturnType<typeof spawnReviewer>): Promise<string[]> {
	const seen: string[] = [];
	for await (const record of spawned.records) seen.push(String(record.type));
	return seen;
}

test("records stream out and a clean exit is reported", async () => {
	const spawned = child(
		'process.stdout.write(\'{"type":"turn_end"}\\n{"type":"agent_settled","aborted":false}\\n\')',
		new AbortController().signal,
	);
	assert.deepEqual(await types(spawned), ["turn_end", "agent_settled"]);
	const done = await spawned.done;
	assert.equal(done.code, 0);
	assert.equal(done.signal, null);
});

test("a non-JSON line is skipped, not fatal", async () => {
	const spawned = child(
		'process.stdout.write("noise\\n{\\"type\\":\\"turn_end\\"}\\nnot json\\n")',
		new AbortController().signal,
	);
	assert.deepEqual(await types(spawned), ["turn_end"]);
	assert.equal((await spawned.done).code, 0);
});

test("a failing child reports its exit code and stderr", async () => {
	const spawned = child('process.stderr.write("boom\\n"); process.exit(2)', new AbortController().signal);
	assert.deepEqual(await types(spawned), []);
	const done = await spawned.done;
	assert.equal(done.code, 2);
	assert.match(done.stderr, /boom/);
});

test("a binary that cannot start resolves instead of throwing", async () => {
	// ENOENT arrives on the 'error' event; without a listener it would take the
	// process down and leave `done` pending forever.
	const spawned = spawnReviewer("pi-review-does-not-exist", [], {
		cwd: process.cwd(),
		signal: new AbortController().signal,
	});
	assert.deepEqual(await types(spawned), []);
	const done = await spawned.done;
	assert.equal(done.code, null);
	assert.match(done.stderr, /ENOENT/);
});

test("aborting kills the child and ends the stream", async () => {
	const controller = new AbortController();
	const spawned = child(
		'process.stdout.write(\'{"type":"turn_start"}\\n\'); setInterval(() => {}, 1000)',
		controller.signal,
	);
	for await (const record of spawned.records) {
		assert.equal(record.type, "turn_start");
		controller.abort();
	}
	const done = await spawned.done;
	assert.equal(done.signal, "SIGTERM");
});
