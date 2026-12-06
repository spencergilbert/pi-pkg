import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import { listSessions, reviewSessionDir } from "../extensions/review/sessions.ts";

const temporary: string[] = [];

after(() => {
	for (const dir of temporary) rmSync(dir, { recursive: true, force: true });
});

function sessionDir(name = "sessions"): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-review-sessions-"));
	temporary.push(dir);
	return join(dir, name);
}

test("the review session dir follows the session dir override", () => {
	assert.equal(
		reviewSessionDir({ PI_CODING_AGENT_SESSION_DIR: "/state/sessions" }, "/config"),
		"/state/sessions/review",
	);
	assert.equal(reviewSessionDir({}, "/config"), "/config/sessions/review");
});

test("a missing directory lists as empty rather than throwing", async () => {
	assert.deepEqual(await listSessions(sessionDir()), []);
});

function seeded(): string {
	const root = mkdtempSync(join(tmpdir(), "pi-review-sessions-"));
	temporary.push(root);
	const dir = join(root, "sessions");
	mkdirSync(dir, { recursive: true });
	const names = ["oldest.jsonl", "middle.jsonl", "newest.jsonl"];
	for (const [index, name] of names.entries()) {
		const path = join(dir, name);
		writeFileSync(path, "{}\n");
		const seconds = 1_700_000_000 + index * 60;
		utimesSync(path, seconds, seconds);
	}
	return dir;
}

test("listing is newest first", async () => {
	const dir = seeded();
	const listed = await listSessions(dir);
	assert.deepEqual(
		listed.map((path) => path.split("/").at(-1)),
		["newest.jsonl", "middle.jsonl", "oldest.jsonl"],
	);
});

test("listing survives a directory that is not there", async () => {
	assert.deepEqual(await listSessions(sessionDir("never-created")), []);
});
