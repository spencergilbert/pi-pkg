/**
 * Minimal scrollable viewer for `/memory` View.
 *
 * `ctx.ui.custom()` owns keyboard input while shown, so Esc/Ctrl+C reaches
 * this component even though the agent is idle. Scrolling keeps long notes
 * readable without opening an editor.
 */

import { Key, matchesKey, truncateToWidth } from "@earendil-works/pi-tui";

export interface NoteViewerTui {
	terminal?: { rows?: number };
	requestRender(): void;
}

export interface NoteViewerTheme {
	fg(color: string, text: string): string;
}

export interface NoteViewerKeybindings {
	matches(data: string, binding: string): boolean;
}

export interface NoteViewerComponent {
	render(width: number): string[];
	handleInput(data: string): void;
	invalidate(): void;
}

export function createNoteViewer(
	title: string,
	content: string,
	tui: NoteViewerTui,
	theme: NoteViewerTheme,
	keybindings: NoteViewerKeybindings,
	done: () => void,
): NoteViewerComponent {
	const lines = content.replace(/\r\n/g, "\n").split("\n");
	let offset = 0;
	let cachedWidth: number | undefined;
	let cachedOffset: number | undefined;
	let cached: string[] | undefined;

	const pageSize = (): number => Math.max(5, (tui.terminal?.rows ?? 24) - 4);
	const maxOffset = (): number => Math.max(0, lines.length - pageSize());
	const clamp = (): void => {
		offset = Math.max(0, Math.min(offset, maxOffset()));
	};
	const invalidate = (): void => {
		cached = undefined;
		cachedWidth = undefined;
		cachedOffset = undefined;
	};

	return {
		render(width: number): string[] {
			clamp();
			if (cached && cachedWidth === width && cachedOffset === offset) return cached;
			const size = pageSize();
			const visible = lines.slice(offset, offset + size);
			const header = theme.fg("accent", truncateToWidth(`Memory: ${title}`, width));
			const footer = theme.fg(
				"dim",
				truncateToWidth(
					`lines ${offset + 1}-${Math.min(offset + size, lines.length)} of ${lines.length} · ↑/↓ scroll · PgUp/PgDn jump · End/Home · Esc close`,
					width,
				),
			);
			cachedWidth = width;
			cachedOffset = offset;
			cached = [header, ...visible.map((line) => truncateToWidth(line, width)), footer];
			return cached;
		},

		handleInput(data: string): void {
			if (keybindings.matches(data, "tui.select.cancel")) {
				done();
				return;
			}
			const page = Math.max(1, pageSize() - 1);
			let changed = true;
			if (matchesKey(data, Key.up)) offset -= 1;
			else if (matchesKey(data, Key.down)) offset += 1;
			else if (matchesKey(data, Key.pageUp)) offset -= page;
			else if (matchesKey(data, Key.pageDown)) offset += page;
			else if (matchesKey(data, Key.home)) offset = 0;
			else if (matchesKey(data, Key.end)) offset = Number.MAX_SAFE_INTEGER;
			else changed = false;
			if (!changed) return;
			clamp();
			invalidate();
			tui.requestRender();
		},

		invalidate,
	};
}
