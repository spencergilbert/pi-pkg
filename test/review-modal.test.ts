import assert from "node:assert/strict";
import test from "node:test";

import { visibleWidth } from "@earendil-works/pi-tui";

import { createReviewModal, type ModalResult } from "../extensions/review/modal.ts";

function harness() {
	const results: ModalResult[] = [];
	let renders = 0;
	const modal = createReviewModal(
		{ requestRender: () => void renders++ },
		{ fg: (_color, text) => text },
		{ matches: (data, binding) => binding === "tui.select.cancel" && data === "\x1b" },
		(result) => results.push(result),
	);
	return { modal, results, renders: () => renders };
}

test("the modal shows the review, the painted line, and the cancel hint", () => {
	const { modal } = harness();
	modal.paint((now) => `review: grep auth · 3 tools · ${now}ms`);
	const lines = modal.component.render(80);
	assert.equal(lines.length, 3);
	assert.match(lines[1] ?? "", /^review: grep auth · 3 tools · \d+ms$/);
	assert.match(lines[2] ?? "", /Esc or Ctrl\+C cancels/);
});

test("before the first paint it says it is starting", () => {
	const { modal } = harness();
	assert.match(modal.component.render(80)[1] ?? "", /^review: starting$/);
});

test("every line fits the width", () => {
	const { modal } = harness();
	modal.paint(() => `review: ${"a".repeat(500)}`);
	for (const width of [10, 20, 80]) {
		for (const line of modal.component.render(width)) {
			// Visible columns, not string length: truncation leaves ANSI resets behind.
			assert.ok(visibleWidth(line) <= width, `${visibleWidth(line)} > ${width}: ${line}`);
		}
	}
});

test("the same width is cached until something changes", () => {
	const { modal } = harness();
	const first = modal.component.render(80);
	assert.equal(modal.component.render(80), first);
	modal.paint(() => "review: moved");
	assert.notEqual(modal.component.render(80), first);
});

test("Esc cancels once, and an already-closed modal ignores it", () => {
	const { modal, results } = harness();
	modal.component.handleInput("x");
	assert.deepEqual(results, []);
	modal.component.handleInput("\x1b");
	modal.component.handleInput("\x1b");
	assert.deepEqual(results, ["cancelled"]);
});

test("closing finishes idempotently, whichever side closed first", () => {
	const { modal, results } = harness();
	modal.component.handleInput("\x1b");
	modal.close("finished");
	assert.deepEqual(results, ["cancelled"]);
});

test("the clock repaints while the stream is silent, and stops on dispose", (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const { modal, renders } = harness();
	assert.equal(renders(), 0);
	t.mock.timers.tick(1_000);
	assert.equal(renders(), 1);
	modal.component.dispose();
	t.mock.timers.tick(1_000);
	assert.equal(renders(), 1);
});
