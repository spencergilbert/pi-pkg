import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import {
	createSessionId,
	defaultSessionBase,
	ensureSessionDir,
	findSessionFile,
	isValidSessionId,
	readSessionId,
	resolveResumeFile,
	subagentSessionDir,
} from "../extensions/subagent/sessions.ts";

const temporary: string[] = [];

after(() => {
	for (const dir of temporary) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-subagent-sessions-"));
	temporary.push(dir);
	return dir;
}

test("the subagent session dir appends /subagent to the resolved base", () => {
	assert.equal(
		defaultSessionBase({ PI_CODING_AGENT_SESSION_DIR: "/state/sessions" }, "/config"),
		"/state/sessions",
	);
	assert.equal(defaultSessionBase({}, "/config"), "/config/sessions");
	assert.equal(subagentSessionDir("/custom/sessions"), "/custom/sessions/subagent");
});

test("ensureSessionDir creates the directory under a caller-provided base", async () => {
	const root = tempDir();
	const base = join(root, "custom-sessions");
	const dir = await ensureSessionDir(base);
	assert.equal(dir, join(base, "subagent"));
	assert.equal(await findSessionFile(dir, "missing"), undefined);
	assert.equal(await findSessionFile(join(root, "absent"), "missing"), undefined);
});

test("an empty session base falls back to the configured absolute session store", async () => {
	const root = tempDir();
	const env = { PI_CODING_AGENT_SESSION_DIR: join(root, "state", "sessions") };
	const dir = await ensureSessionDir("", env, join(root, "config"));
	assert.equal(dir, join(root, "state", "sessions", "subagent"));

	const relative = await ensureSessionDir("", { PI_CODING_AGENT_SESSION_DIR: "relative-sessions" }, join(root, "config"));
	assert.equal(relative, join(process.cwd(), "relative-sessions", "subagent"));
	assert.equal(relative.startsWith("/"), true);
	rmSync(relative, { recursive: true, force: true });
});

test("generated session ids are valid for --session-id", () => {
	const id = createSessionId();
	assert.equal(isValidSessionId(id), true);
	assert.ok(id.startsWith("subagent-"));
	assert.equal(isValidSessionId("-leading"), false);
	assert.equal(isValidSessionId("has space"), false);
});

test("resume resolution only accepts child sessions under the session directory", async () => {
	const root = tempDir();
	const sessionDir = await ensureSessionDir(join(root, "sessions"));
	const childHeader = (id: string) => `${JSON.stringify({ type: "session", version: 3, id, cwd: root })}\n`;
	const child = join(sessionDir, "20260101_child-1.jsonl");
	writeFileSync(child, childHeader("child-1"));

	assert.equal(await resolveResumeFile(sessionDir, "child-1"), child);
	assert.equal(await resolveResumeFile(sessionDir, child), child);

	const parent = join(root, "parent-session.jsonl");
	writeFileSync(parent, childHeader("parent"));
	assert.equal(await resolveResumeFile(sessionDir, parent), undefined);
	assert.equal(await resolveResumeFile(sessionDir, "parent"), undefined);

	const escape = join(sessionDir, "escape.jsonl");
	symlinkSync(parent, escape);
	assert.equal(await resolveResumeFile(sessionDir, escape), undefined);

	const notSession = join(sessionDir, "20260101_bad.jsonl");
	writeFileSync(notSession, "not a session\n");
	assert.equal(await resolveResumeFile(sessionDir, notSession), undefined);
	assert.equal(await resolveResumeFile(sessionDir, "bad"), undefined);
});

test("session files are found by id suffix or header fallback, and ids read from headers", async () => {
	const dir = tempDir();
	const id = "subagent-test-1";
	const header = JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd: "/repo" });
	const suffixFile = join(dir, `20260101_${id}.jsonl`);
	writeFileSync(suffixFile, `${header}\n`);
	assert.equal(await findSessionFile(dir, id), suffixFile);
	assert.equal(await readSessionId(suffixFile), id);

	const fallbackDir = tempDir();
	const fallbackFile = join(fallbackDir, "renamed.jsonl");
	// A huge history after the header should not affect header parsing.
	writeFileSync(fallbackFile, `${header}\n${"x".repeat(200_000)}\n`);
	assert.equal(await findSessionFile(fallbackDir, id), fallbackFile);

	mkdirSync(join(fallbackDir, "subdir"));
	writeFileSync(join(fallbackDir, "broken.jsonl"), "not json\n");
	writeFileSync(join(fallbackDir, "other.jsonl"), `${JSON.stringify({ type: "session", id: "other" })}\n`);
	assert.equal(await findSessionFile(fallbackDir, "nope"), undefined);
	assert.equal(await readSessionId(join(fallbackDir, "other.jsonl")), "other");
	assert.equal(await readSessionId(join(fallbackDir, "broken.jsonl")), undefined);
});
