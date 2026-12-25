/**
 * Subagent — persistent child session storage.
 *
 * Child sessions live under `<session base>/subagent/`, separate from the
 * human's `/resume` sessions, and are never pruned in phase 1. The base comes
 * from the live session manager so `--session-dir`, `sessionDir`, and
 * `PI_CODING_AGENT_SESSION_DIR` all apply. Each fresh run gets a generated
 * `--session-id` so the file can be identified deterministically without racing
 * a directory diff across parallel tasks.
 */

import { randomUUID } from "node:crypto";
import { mkdir, open, readdir, realpath, stat } from "node:fs/promises";
import { join, resolve, sep } from "node:path";

import { getAgentDir } from "@earendil-works/pi-coding-agent";

const HEADER_MAX_BYTES = 64 * 1024;

/** Fallback base for tests and callers without a session manager. */
export function defaultSessionBase(
	env: NodeJS.ProcessEnv = process.env,
	agentDir: string = getAgentDir(),
): string {
	return env.PI_CODING_AGENT_SESSION_DIR || join(agentDir, "sessions");
}

/** Resolve an explicit base, falling back to the configured default when empty/absent. */
export function resolveSessionBase(
	baseDir: string | undefined,
	env: NodeJS.ProcessEnv = process.env,
	agentDir: string = getAgentDir(),
): string {
	const raw = baseDir && baseDir.trim() ? baseDir : defaultSessionBase(env, agentDir);
	return resolve(raw);
}

export function subagentSessionDir(baseDir: string): string {
	return join(baseDir, "subagent");
}

export async function ensureSessionDir(
	baseDir?: string,
	env: NodeJS.ProcessEnv = process.env,
	agentDir: string = getAgentDir(),
): Promise<string> {
	const dir = subagentSessionDir(resolveSessionBase(baseDir, env, agentDir));
	await mkdir(dir, { recursive: true });
	return dir;
}

export function isValidSessionId(id: string): boolean {
	return /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(id);
}

export function createSessionId(): string {
	return `subagent-${randomUUID()}`;
}

/** Read only the first line of a JSONL file, bounded so long sessions stay cheap. */
async function readFirstLine(file: string): Promise<string | undefined> {
	let handle: Awaited<ReturnType<typeof open>> | undefined;
	try {
		handle = await open(file, "r");
		const chunks: Buffer[] = [];
		let total = 0;
		const buffer = Buffer.alloc(4096);
		while (total < HEADER_MAX_BYTES) {
			const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
			if (bytesRead === 0) break;
			const chunk = buffer.subarray(0, bytesRead);
			const newline = chunk.indexOf(0x0a);
			if (newline >= 0) {
				chunks.push(Buffer.from(chunk.subarray(0, newline)));
				break;
			}
			chunks.push(Buffer.from(chunk));
			total += bytesRead;
		}
		if (chunks.length === 0) return undefined;
		return Buffer.concat(chunks).toString("utf8");
	} catch {
		return undefined;
	} finally {
		await handle?.close().catch(() => undefined);
	}
}

async function readHeader(file: string): Promise<{ type?: unknown; id?: unknown } | undefined> {
	const line = await readFirstLine(file);
	if (!line) return undefined;
	try {
		return JSON.parse(line) as { type?: unknown; id?: unknown };
	} catch {
		return undefined;
	}
}

/**
 * Locate a child's session file. Pi names files `<timestamp>_<id>.jsonl`; the
 * header scan is a fallback in case the naming scheme changes.
 */
export async function findSessionFile(dir: string, sessionId: string): Promise<string | undefined> {
	let names: string[];
	try {
		names = await readdir(dir);
	} catch {
		return undefined;
	}
	const exact = names.find((name) => name === `${sessionId}.jsonl` || name.endsWith(`_${sessionId}.jsonl`));
	if (exact) return join(dir, exact);

	for (const name of names) {
		if (!name.endsWith(".jsonl")) continue;
		const file = join(dir, name);
		const header = await readHeader(file);
		if (header?.type === "session" && header.id === sessionId) return file;
	}
	return undefined;
}

export async function readSessionId(file: string): Promise<string | undefined> {
	const header = await readHeader(file);
	return header?.type === "session" && typeof header.id === "string" ? header.id : undefined;
}

/**
 * Resolve a resume target to an existing child session under `sessionDir`.
 * Accepts an id present in the directory or a path whose realpath stays inside
 * it; anything else (parent sessions, sibling projects, symlink escapes, or
 * non-session files) is rejected.
 */
export async function resolveResumeFile(sessionDir: string, resume: string): Promise<string | undefined> {
	const realDir = await realpath(sessionDir).catch(() => resolve(sessionDir));
	const contained = async (candidate: string): Promise<string | undefined> => {
		let real: string;
		try {
			real = await realpath(candidate);
		} catch {
			return undefined;
		}
		if (!real.startsWith(realDir + sep)) return undefined;
		const info = await stat(real).catch(() => null);
		if (!info?.isFile()) return undefined;
		return (await readSessionId(real)) ? real : undefined;
	};

	if (resume.includes("/") || resume.includes("\\")) {
		return contained(resume);
	}
	const found = await findSessionFile(sessionDir, resume);
	if (found) return contained(found);
	return contained(resume);
}
