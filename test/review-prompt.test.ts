import assert from "node:assert/strict";
import test from "node:test";

import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize } from "@earendil-works/pi-coding-agent";

import type { Changeset } from "../extensions/review/changeset.ts";
import { buildReviewPrompt, provenanceLine, reviewedLabel } from "../extensions/review/prompt.ts";
import { assembleSpec } from "../extensions/review/spec.ts";

function changeset(overrides: Partial<Changeset> = {}): Changeset {
	return {
		baseline: { vcs: "jj", from: "0123456789abcdef", origin: "trunk" },
		commits: "abc1234 add the thing",
		stat: " extensions/loop/index.ts | 12 +++++",
		diff: "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n",
		diffBytes: 60,
		untracked: [],
		dirty: false,
		truncated: false,
		diffCommand: "jj diff --from 0123456789abcdef",
		head: "fedcba9876543210",
		...overrides,
	};
}

const spec = assembleSpec({ explicit: "Add a --dry-run flag to loop clear." });

test("the prompt carries the spec, the change set, and the contract", () => {
	const prompt = buildReviewPrompt({ spec, changeset: changeset() });
	assert.match(prompt, /This review is read-only/);
	assert.match(prompt, /## What was asked\n\nAdd a --dry-run flag to loop clear\./);
	assert.match(prompt, /## Change set\n\nBaseline: the fork point with `trunk\(\)` \(0123456789ab\)\. Repository: jj\./);
	assert.match(prompt, /### Commits\n\n```text\nabc1234 add the thing\n```/);
	assert.match(prompt, /```diff\ndiff --git a\/x b\/x/);
	assert.match(prompt, /## Requirements first/);
	assert.match(prompt, /## Severity/);
	assert.match(prompt, /\*\*Verdict:\*\*/);
	assert.ok(prompt.endsWith("\n"));
});

test("the provenance line names the spec, the baseline, and what was reviewed", () => {
	const line = provenanceLine({ spec, changeset: changeset() });
	assert.equal(
		line,
		"Spec: `--for` · Baseline: the fork point with `trunk()` (0123456789ab) · Reviewed: `fedcba987654` (working copy)",
	);
	assert.match(buildReviewPrompt({ spec, changeset: changeset() }), new RegExp(line.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("the reviewed tip is named per VCS, and omitted when it cannot be", () => {
	assert.equal(reviewedLabel(changeset()), "`fedcba987654` (working copy)");
	assert.equal(
		reviewedLabel(changeset({ baseline: { vcs: "git", from: "0123456789abcdef", origin: "trunk" } })),
		"`fedcba987654` + working tree",
	);
	assert.equal(reviewedLabel(changeset({ head: null })), "the working copy");
});

test("a prompt without a spec says so instead of inventing intent", () => {
	const prompt = buildReviewPrompt({ spec: assembleSpec({ messages: [] }), changeset: changeset() });
	assert.match(prompt, /No request was captured for this change/);
	assert.match(prompt, /Spec: none — no request was captured/);
});

test("an empty commits list does not render an empty section", () => {
	const prompt = buildReviewPrompt({ spec, changeset: changeset({ commits: "" }) });
	assert.doesNotMatch(prompt, /### Commits/);
});

test("untracked files are listed with the reason they matter", () => {
	const prompt = buildReviewPrompt({ spec, changeset: changeset({ untracked: ["new.md", "dir/other.ts"] }) });
	assert.match(prompt, /### Untracked files \(2\)\n\n- new\.md\n- dir\/other\.ts/);
	assert.match(prompt, /Untracked code is part of the change set/);
	assert.doesNotMatch(buildReviewPrompt({ spec, changeset: changeset() }), /Untracked/);
});

test("a truncated diff points at the patch and Pi's read limits", () => {
	const patchPath = "/repo/.pi/review/2026-12-06.patch";
	const prompt = buildReviewPrompt({
		spec,
		changeset: changeset({ truncated: true, diffBytes: 290_763 }),
		patchPath,
	});
	assert.match(prompt, new RegExp(`The diff is ${formatSize(290_763).replace(".", "\\.")} and is not inlined`));
	assert.ok(prompt.includes(patchPath));
	assert.ok(prompt.includes(`${DEFAULT_MAX_LINES} lines`));
	assert.ok(prompt.includes(formatSize(DEFAULT_MAX_BYTES)));
	assert.match(prompt, /grep/);
	assert.match(prompt, /```text\n extensions\/loop\/index\.ts \| 12/);
	assert.doesNotMatch(prompt, /```diff/);
});

test("a truncated diff with no patch file asks rather than guessing", () => {
	const prompt = buildReviewPrompt({ spec, changeset: changeset({ truncated: true, diffBytes: 290_763 }) });
	assert.match(prompt, /It is not inlined in this prompt\./);
	assert.match(prompt, /Ask for the file rather than guessing at the change\./);
});

test("an oversized diffstat is capped, so the patch fallback can still fit", () => {
	const stat = Array.from({ length: 500 }, (_, index) => ` file-${index}.ts | 1 +`).join("\n");
	const prompt = buildReviewPrompt({
		spec,
		changeset: changeset({ truncated: true, stat, diffBytes: 200_000 }),
		patchPath: "/tmp/patches/diff-1.patch",
	});
	assert.match(prompt, /… 420 more files/);
	assert.equal(prompt.split("\n").filter((line) => /file-\d+\.ts/.test(line)).length, 80);
	assert.match(prompt, /It is written to `\/tmp\/patches\/diff-1\.patch`\./);
});

test("findings are attributed, and pre-existing ones never block", () => {
	const prompt = buildReviewPrompt({ spec, changeset: changeset() });
	assert.match(prompt, /Introduced or exposed here/);
	assert.match(prompt, /belongs under "Pre-existing"/);
	assert.match(prompt, /## Pre-existing/);
	assert.match(prompt, /never affects the verdict/);
});
