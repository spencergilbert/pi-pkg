/**
 * Review — reviewer session storage
 *
 * A review's session is kept, so the transcript can be read afterwards and
 * resumed for a follow-up (`pi --session <file>`). It lives beside the human's
 * sessions rather than inside them — findable, but out of `/resume`.
 *
 * `getSessionsDir()` is not exported from the package root, so the base is
 * derived the same way: `PI_CODING_AGENT_SESSION_DIR`, else
 * `<agent dir>/sessions`.
 *
 * Nothing is pruned here. Pi keeps every session (`~/.local/state/pi/sessions`
 * runs to hundreds of files), so a review-specific retention rule would be a
 * second, surprising policy — a transcript vanishing on a timer while ordinary
 * sessions never do. Isolation is the mitigation instead: they all live in
 * `review/`, so clearing them is one `rm`, and a Pi-wide retention feature would
 * be the right place for anything automatic.
 */

import { mkdir, readdir, stat } from "node:fs/promises";
import { join } from "node:path";

import { getAgentDir } from "@earendil-works/pi-coding-agent";

export function reviewSessionDir(env: NodeJS.ProcessEnv = process.env, agentDir: string = getAgentDir()): string {
	const base = env.PI_CODING_AGENT_SESSION_DIR || join(agentDir, "sessions");
	return join(base, "review");
}

export const USAGE_LOG = "usage.jsonl";

/** Session files in `dir`, newest first. A missing directory is empty, not an error. */
export async function listSessions(dir: string): Promise<string[]> {
	// `usage.jsonl` lives in the same directory but is not a session; without
	// this the "new session" would be found by absence rather than by kind.
	const entries = (await readdir(dir).catch(() => [] as string[])).filter((name) => name !== USAGE_LOG);
	const dated = await Promise.all(
		entries.map(async (name) => {
			const path = join(dir, name);
			const info = await stat(path).catch(() => null);
			return info?.isFile() ? { path, mtime: info.mtimeMs } : null;
		}),
	);
	return dated
		.filter((entry): entry is { path: string; mtime: number } => entry !== null)
		.sort((left, right) => right.mtime - left.mtime)
		.map((entry) => entry.path);
}

/** Create the directory if needed. Called before every review. */
export async function ensureSessionDir(): Promise<string> {
	const dir = reviewSessionDir();
	await mkdir(dir, { recursive: true });
	return dir;
}
