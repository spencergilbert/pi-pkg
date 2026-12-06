/**
 * The review's foreground modal.
 *
 * `/review` awaits the reviewer inside the command handler, and while it does
 * the agent is idle — so there is no active run for Esc to abort and
 * `ctx.signal` is undefined (Pi documents extension commands as idle contexts).
 * A `ctx.ui.custom()` component owns input for as long as it is shown, which is
 * what makes cancellation reachable at all: Esc (and Ctrl+C, both mapped to
 * `tui.select.cancel`) is the modal's key, not the agent's.
 *
 * It also moves the progress display out of the footer. A footer only repaints
 * when something calls `setStatus`, so a reviewer stuck between tool calls
 * looks identical to one that is working; the modal owns a clock instead and
 * repaints every second, which is what makes "alive" mean something. The line
 * itself is supplied by `run.ts` as a painter — `(now) => statusLine(...)` — so
 * elapsed time keeps moving without the stream emitting anything.
 *
 * Every line is truncated with `truncateToWidth`, not `slice`: ANSI styling and
 * wide characters make string length the wrong measure.
 */

import { truncateToWidth } from "@earendil-works/pi-tui";

/** Minimal structural types: what a component needs, not the whole TUI. */
export interface ModalTui {
	requestRender(): void;
}

export interface ModalTheme {
	fg(color: string, text: string): string;
}

export interface ModalKeybindings {
	matches(data: string, binding: string): boolean;
}

export type ModalResult = "cancelled" | "finished";

export interface ReviewModal {
	component: {
		render(width: number): string[];
		handleInput(data: string): void;
		invalidate(): void;
		dispose(): void;
	};
	/** The line to show; `undefined` once the review has ended. */
	paint(render: ((now: number) => string) | undefined): void;
	/** Close the modal; idempotent, whichever side finished first. */
	close(result: ModalResult): void;
}

const TICK_MS = 1_000;

export function createReviewModal(
	tui: ModalTui,
	theme: ModalTheme,
	keybindings: ModalKeybindings,
	done: (result: ModalResult) => void,
): ReviewModal {
	let painter: ((now: number) => string) | undefined;
	let cachedWidth: number | undefined;
	let cached: string[] | undefined;
	let finished = false;

	const invalidate = (): void => {
		cachedWidth = undefined;
		cached = undefined;
	};
	const finish = (result: ModalResult): void => {
		if (finished) return;
		finished = true;
		clearInterval(timer);
		done(result);
	};

	// Repaint on the clock, not on the stream: between tool calls the stream is
	// silent, and silence must read as "still running, this long".
	const timer = setInterval(() => {
		if (finished) return;
		invalidate();
		tui.requestRender();
	}, TICK_MS);
	(timer as { unref?: () => void }).unref?.();

	const component = {
		render(width: number): string[] {
			if (cached && cachedWidth === width) return cached;
			cachedWidth = width;
			const line = painter ? painter(Date.now()) : "review: starting";
			cached = [
				theme.fg("accent", truncateToWidth("Review — separate, read-only process", width)),
				truncateToWidth(line, width),
				theme.fg("dim", truncateToWidth("Esc or Ctrl+C cancels; the reviewer cannot write", width)),
			];
			return cached;
		},
		handleInput(data: string): void {
			if (keybindings.matches(data, "tui.select.cancel")) finish("cancelled");
		},
		invalidate,
		dispose(): void {
			clearInterval(timer);
		},
	};

	return {
		component,
		paint(next) {
			painter = next;
			invalidate();
			tui.requestRender();
		},
		close: finish,
	};
}
