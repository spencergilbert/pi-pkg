/**
 * Render an extracted skeleton into compact model-facing text.
 *
 * Every line is one folded signature plus an inclusive `[start-end]` range.
 * Lines are capped so a generated file or a very long type signature cannot
 * turn the index into a second full read.
 */

import { SECTION_ORDER, type Skeleton, type SkeletonItem } from "./extract.ts";

export const MAX_LINE_CHARS = 240;
export const MAX_OUTPUT_LINES = 400;

export interface RenderOptions {
	maxLineChars?: number;
	maxLines?: number;
}

export interface RenderResult {
	text: string;
	truncated: boolean;
}

export function formatRange(startLine: number, endLine: number): string {
	return startLine === endLine ? `[${startLine}]` : `[${startLine}-${endLine}]`;
}

export function truncateIndexText(text: string, maxChars: number): { text: string; truncated: boolean } {
	if (text.length <= maxChars) return { text, truncated: false };
	const suffix = " ...[truncated]";
	const available = Math.max(0, maxChars - suffix.length);
	return { text: `${text.slice(0, available).trimEnd()}${suffix}`, truncated: true };
}

function renderLine(prefix: string, entry: SkeletonItem, maxChars: number): { line: string; truncated: boolean } {
	const range = ` ${formatRange(entry.startLine, entry.endLine)}`;
	const available = Math.max(1, maxChars - prefix.length - range.length);
	const truncated = truncateIndexText(entry.text, available);
	return { line: `${prefix}${truncated.text}${range}`, truncated: truncated.truncated };
}

export function renderSkeleton(skeleton: Skeleton, options: RenderOptions = {}): RenderResult {
	const maxLineChars = options.maxLineChars ?? MAX_LINE_CHARS;
	const maxLines = options.maxLines ?? MAX_OUTPUT_LINES;
	const lines: string[] = [];
	let truncated = false;

	const push = (line: string): boolean => {
		if (lines.length >= maxLines) {
			if (lines[lines.length - 1] !== "... [output truncated]") {
				lines[lines.length - 1] = "... [output truncated]";
			}
			truncated = true;
			return false;
		}
		lines.push(line);
		return true;
	};

	for (const section of SECTION_ORDER) {
		const items = skeleton[section];
		if (items.length === 0) continue;
		if (lines.length > 0 && !push("")) break;
		if (!push(`${section}:`)) break;
		let stop = false;
		for (const entry of items) {
			const rendered = renderLine("  ", entry, maxLineChars);
			truncated ||= rendered.truncated;
			if (!push(rendered.line)) {
				stop = true;
				break;
			}
			for (const child of entry.children ?? []) {
				const childRendered = renderLine("    ", child, maxLineChars);
				truncated ||= childRendered.truncated;
				if (!push(childRendered.line)) {
					stop = true;
					break;
				}
			}
			if (stop) break;
		}
		if (stop) break;
	}

	if (lines.length === 0) {
		return {
			text: "[no entries: nothing to index in this file - use read instead]",
			truncated: false,
		};
	}
	return { text: lines.join("\n"), truncated };
}
