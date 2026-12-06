import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";

import {
	deleteLoopMirror,
	ensureLoopExcludes,
	loopChecksDir,
	loopIndexPath,
	loopMirrorDir,
	loopMirrorPath,
	loopRootDir,
	readLoopIndex,
	recentLoops,
	removeLoopIndexEntry,
	upsertLoopIndex,
	writeLoopMirror,
} from "../extensions/loop/storage.ts";
import { createLoop } from "../extensions/loop/state.ts";

const NOW = 1_700_000_000_000;
const temporary: string[] = [];

after(() => {
	for (const dir of temporary) rmSync(dir, { recursive: true, force: true });
});

function tempDir(git: boolean): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-loop-test-"));
	temporary.push(dir);
	if (git) execFileSync("git", ["init", "-q"], { cwd: dir });
	return dir;
}

function gitStatus(dir: string): string {
	return execFileSync("git", ["status", "--porcelain"], { cwd: dir, encoding: "utf8" }).trim();
}

test("loop paths live under the config dir", () => {
	const dir = tempDir(false);
	const loop = createLoop("fix it", { now: NOW });
	assert.equal(loopRootDir(dir), join(dir, CONFIG_DIR_NAME, "loop"));
	assert.equal(loopMirrorDir(dir, loop.shortId), join(dir, CONFIG_DIR_NAME, "loop", loop.shortId));
	assert.equal(loopMirrorPath(dir, loop.shortId), join(dir, CONFIG_DIR_NAME, "loop", loop.shortId, "loop.json"));
	assert.equal(loopChecksDir(dir, loop.shortId), join(dir, CONFIG_DIR_NAME, "loop", loop.shortId, "checks"));
	assert.equal(loopIndexPath(dir), join(dir, CONFIG_DIR_NAME, "loop", "index.json"));
});

test("loop paths reject unsafe short ids", () => {
	const dir = tempDir(false);
	assert.throws(() => loopMirrorDir(dir, "../escape"), /unsafe loop short id/);
	assert.throws(() => loopMirrorDir(dir, ""), /unsafe loop short id/);
});

test("ensureLoopExcludes writes both entries once", () => {
	const dir = tempDir(true);
	ensureLoopExcludes(dir);
	const exclude = readFileSync(join(dir, ".git", "info", "exclude"), "utf8");
	assert.match(exclude, new RegExp(`^${CONFIG_DIR_NAME}/loop/$`, "m"));
	assert.match(exclude, new RegExp(`^${CONFIG_DIR_NAME}/plans/$`, "m"));

	ensureLoopExcludes(dir);
	const lines = readFileSync(join(dir, ".git", "info", "exclude"), "utf8")
		.split("\n")
		.filter((line) => line.trim() === `${CONFIG_DIR_NAME}/loop/`);
	assert.equal(lines.length, 1);
});

test("ensureLoopExcludes preserves existing content", () => {
	const dir = tempDir(true);
	const excludePath = join(dir, ".git", "info", "exclude");
	writeFileSync(excludePath, "# custom\n*.tmp", "utf8");
	ensureLoopExcludes(dir);
	const exclude = readFileSync(excludePath, "utf8");
	assert.match(exclude, /# custom\n\*\.tmp\n/);
	assert.match(exclude, new RegExp(`${CONFIG_DIR_NAME}/loop/`));
});

test("ensureLoopExcludes is a no-op outside a git repository", () => {
	const dir = tempDir(false);
	assert.doesNotThrow(() => ensureLoopExcludes(dir));
	assert.deepEqual(readLoopIndex(dir), []);
});

test("writeLoopMirror writes the snapshot, checks dir, and index entry", () => {
	const dir = tempDir(true);
	ensureLoopExcludes(dir);
	const loop = createLoop("fix it", { checks: ["npm test"], now: NOW });
	writeLoopMirror(dir, loop);

	const mirrored = JSON.parse(readFileSync(loopMirrorPath(dir, loop.shortId), "utf8")) as { id: string; status: string };
	assert.equal(mirrored.id, loop.id);
	assert.equal(mirrored.status, "active");
	assert.ok(existsSync(loopChecksDir(dir, loop.shortId)));

	const index = readLoopIndex(dir);
	assert.deepEqual(index, [
		{
			id: loop.id,
			shortId: loop.shortId,
			name: loop.name,
			status: "active",
			createdAt: NOW,
			updatedAt: NOW,
		},
	]);
	assert.equal(gitStatus(dir), "");
});

test("upsertLoopIndex replaces by id and sorts newest first", () => {
	const dir = tempDir(false);
	const first = createLoop("first", { now: NOW });
	const second = createLoop("second", { now: NOW + 10 });
	writeLoopMirror(dir, first);
	writeLoopMirror(dir, second);
	assert.deepEqual(
		readLoopIndex(dir).map((entry) => entry.name),
		["second", "first"],
	);

	writeLoopMirror(dir, { ...first, status: "paused", updatedAt: NOW + 20 });
	const index = readLoopIndex(dir);
	assert.equal(index.length, 2);
	assert.equal(index[0].id, first.id);
	assert.equal(index[0].status, "paused");
});

test("removeLoopIndexEntry and deleteLoopMirror remove only the target", () => {
	const dir = tempDir(true);
	ensureLoopExcludes(dir);
	const first = createLoop("first", { now: NOW });
	const second = createLoop("second", { now: NOW + 1 });
	writeLoopMirror(dir, first);
	writeLoopMirror(dir, second);

	removeLoopIndexEntry(dir, first.id);
	assert.deepEqual(readLoopIndex(dir).map((entry) => entry.id), [second.id]);

	writeLoopMirror(dir, first);
	deleteLoopMirror(dir, second);
	assert.deepEqual(readLoopIndex(dir).map((entry) => entry.id), [first.id]);
	assert.throws(() => readFileSync(loopMirrorPath(dir, second.shortId), "utf8"));
	assert.ok(readFileSync(loopMirrorPath(dir, first.shortId), "utf8").length > 0);
});

test("recentLoops sorts by update time and honors the limit", () => {
	const dir = tempDir(false);
	for (let i = 0; i < 4; i++) {
		writeLoopMirror(dir, createLoop(`loop ${i}`, { now: NOW + i }));
	}
	assert.deepEqual(
		recentLoops(dir, 2).map((entry) => entry.name),
		["loop-3", "loop-2"],
	);
	assert.equal(recentLoops(dir, 0).length, 0);
});

test("readLoopIndex tolerates a missing or corrupt index", () => {
	const dir = tempDir(false);
	assert.deepEqual(readLoopIndex(dir), []);
	mkdirSync(join(loopRootDir(dir)), { recursive: true });
	writeFileSync(loopIndexPath(dir), "{ not json", "utf8");
	assert.deepEqual(readLoopIndex(dir), []);
	writeFileSync(loopIndexPath(dir), JSON.stringify([{ id: "" }, { no: "id" }, 42]), "utf8");
	assert.deepEqual(readLoopIndex(dir), []);
});

test("readLoopIndex normalizes missing fields", () => {
	const dir = tempDir(false);
	mkdirSync(loopRootDir(dir), { recursive: true });
	writeFileSync(
		loopIndexPath(dir),
		JSON.stringify([{ id: "abcdef12-0000-0000-0000-000000000000", status: "weird", name: "  " }]),
		"utf8",
	);
	const [entry] = readLoopIndex(dir);
	assert.equal(entry.shortId, "abcdef12");
	assert.equal(entry.status, "draft");
	assert.equal(entry.name, "loop");
	assert.equal(entry.updatedAt, entry.createdAt);
});

test("excludes cover a session started in a subdirectory", () => {
	const dir = tempDir(true);
	const sub = join(dir, "sub");
	mkdirSync(sub, { recursive: true });
	ensureLoopExcludes(sub);
	const exclude = readFileSync(join(dir, ".git", "info", "exclude"), "utf8");
	// A pattern with a separator is anchored at the repository root, so it needs
	// the working directory's prefix to match `sub/.pi/loop/`.
	assert.match(exclude, new RegExp(`^sub/${CONFIG_DIR_NAME}/loop/$`, "m"));
	assert.match(exclude, new RegExp(`^sub/${CONFIG_DIR_NAME}/plans/$`, "m"));
});

test("the same directory is not appended twice, and a root session still excludes the root", () => {
	const dir = tempDir(true);
	ensureLoopExcludes(dir);
	ensureLoopExcludes(dir);
	const exclude = readFileSync(join(dir, ".git", "info", "exclude"), "utf8");
	const lines = exclude.split("\n").filter((line) => line.includes(CONFIG_DIR_NAME));
	assert.equal(new Set(lines).size, lines.length);
	assert.match(exclude, new RegExp(`^${CONFIG_DIR_NAME}/loop/$`, "m"));
});
