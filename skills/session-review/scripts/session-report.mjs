#!/usr/bin/env node
/**
 * session-report.mjs — normalize Pi session logs into a loose JSONL stream.
 *
 * Reads Pi's v3 session JSONL and prints one JSON object per tool call, joining
 * each call with its result. It deliberately does no aggregation beyond a few
 * filters: pipe the output into `jq` (or anything else) to slice it however the
 * current question needs.
 *
 * `--usage` switches the record type: one object per model-attributed usage
 * event (assistant message, `usage` entry, or compaction) instead of per tool
 * call. That is the normalizer for token/cost/model questions, so they stop
 * being ad-hoc jq over 100 MB of raw log. The two modes never mix in one stream.
 *
 * Tool-call record fields (loose — extra fields may be added; ignore what you
 * don't use):
 *   ts       ISO timestamp of the assistant message that requested the call
 *   session  session id
 *   project  working directory the session ran in
 *   tool     tool name
 *   ok       true | false | null (null = no result was recorded)
 *   bytes    byte length of the result content (null when there was no result)
 *   msg      per-file assistant-message index; calls sharing a msg ran together
 *   err      short error text, only when ok === false
 *   args     tool arguments, only with --args (long strings clipped)
 *   details  result details, only with --details (long strings clipped)
 *
 * --usage record fields:
 *   ts, session, project   as above
 *   kind                   "assistant" | "usage" | "compaction" | "compaction_stats"
 *   model, provider, api   model attribution (see the inheritance note below)
 *   input, output, reasoning, cacheRead, cacheWrite, cacheWrite1h, total
 *                          token counts, copied from message.usage; `reasoning`
 *                          is already inside `output`, and absent keys stay
 *                          absent rather than becoming 0
 *   cost                   usage.cost.total, catalog-priced at write time
 *   calls                  tool calls requested by this message (assistant only)
 *   stop, err              stopReason, and errorMessage when it errored/aborted
 *   op, tokensBefore       kind-specific: usage entry `kind`, tokens summarized
 *   outcome, reason, fromExtension, fallbackReason, durationMs, cacheHitRatio,
 *                          timings
 *                          compaction_stats rows only, copied from the
 *                          `compaction-stats` custom entry the compaction
 *                          extension writes. These rows carry no token counts:
 *                          the `compaction` row already accounts for the money,
 *                          and duplicating usage here would double-count it.
 *
 * It fails loudly rather than guessing: invalid JSON, a non-v3 header, a
 * malformed assistant message/tool call, a result for an unknown call id, or a
 * `usage` entry with no `usage` object abort with a `file:line` message and a
 * non-zero exit. Unknown entry types and unknown fields are ignored. Compaction
 * entries with no `usage` are a legitimate absence and are simply not emitted.
 *
 * Scale notes: `--since` skips session files whose mtime predates the cutoff
 * (append-only files make that sound, with slack), and `--usage` writes each
 * record as it parses, so neither the read nor the memory cost grows with the
 * age of the history. `--stats` reports what was read, skipped, and emitted.
 */

import { closeSync, createReadStream, existsSync, fstatSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import { homedir } from "node:os";
import { basename, join, resolve, sep } from "node:path";

const SESSION_VERSION = 3;
const DEFAULT_ARG_BYTES = 200;
const ERR_MAX_CHARS = 200;
const USAGE_TOKEN_KEYS = ["input", "output", "cacheRead", "cacheWrite", "cacheWrite1h", "reasoning"];
// Session files are append-only, so no entry can be newer than the file's last
// write — which lets `--since` skip whole files unread. The slack covers clock
// changes and restores, where an mtime can land behind the entries it holds.
const MTIME_SLACK_MS = 24 * 3_600_000;

class Fail extends Error {}

const USAGE = `Usage: session-report.mjs [options]

Normalize Pi session logs into JSONL (one object per tool call). Filtering is
built in; aggregation is left to jq.

Options:
  --dir <path>        session directory (default: $PI_CODING_AGENT_SESSION_DIR,
                      else ~/.local/state/pi/sessions, else ~/.pi/agent/sessions)
  --since <when>      only records at/after <when>: 30d, 12h, 2w, or an ISO date
                      (session files older than the cutoff are skipped unread)
  --tool <a,b>        only these tool names (comma-separated)
  --project <path>    only sessions in this directory or below it
  --session <id>      only this session id (exact or prefix)
  --errors-only       only calls whose result reported an error
  --args              include tool arguments (long strings clipped)
  --details           include result details (long strings clipped)
  --arg-bytes <n>     clip strings longer than n chars (default ${DEFAULT_ARG_BYTES})
  --allow-dangling    tolerate results whose call was never seen
  --usage             emit usage records (per message/compaction) instead of
                      tool-call records; --tool/--errors-only/--args/
                      --details/--arg-bytes/--allow-dangling do not apply
  --stats             write a summary line to stderr (files read, files skipped
                      by mtime, records emitted, elapsed ms)
  -h, --help          show this help
`;

function parseSince(value) {
  const relative = /^(\d+)([dhw])$/.exec(value.trim());
  if (relative) {
    const amount = Number(relative[1]);
    const unit = { d: 86_400_000, h: 3_600_000, w: 604_800_000 }[relative[2]];
    return new Date(Date.now() - amount * unit);
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Fail(`invalid --since value: ${value} (use 30d, 12h, 2w, or an ISO date)`);
  }
  return date;
}

function parseArgs(argv) {
  const opts = {
    dir: undefined,
    since: undefined,
    tools: undefined,
    project: undefined,
    session: undefined,
    errorsOnly: false,
    includeArgs: false,
    includeDetails: false,
    argBytes: DEFAULT_ARG_BYTES,
    allowDangling: false,
    usage: false,
    stats: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      const next = argv[++i];
      if (next === undefined) throw new Fail(`missing value for ${arg}`);
      return next;
    };
    switch (arg) {
      case "--dir": opts.dir = value(); break;
      case "--since": opts.since = parseSince(value()); break;
      case "--tool": opts.tools = new Set(value().split(",").map((name) => name.trim()).filter(Boolean)); break;
      case "--project": opts.project = resolve(value()); break;
      case "--session": opts.session = value(); break;
      case "--errors-only": opts.errorsOnly = true; break;
      case "--args": opts.includeArgs = true; break;
      case "--details": opts.includeDetails = true; break;
      case "--arg-bytes": {
        const n = Number(value());
        if (!Number.isFinite(n) || n < 0) throw new Fail("--arg-bytes must be a non-negative number");
        opts.argBytes = Math.floor(n);
        break;
      }
      case "--allow-dangling": opts.allowDangling = true; break;
      case "--usage": opts.usage = true; break;
      case "--stats": opts.stats = true; break;
      case "--help": case "-h": opts.help = true; break;
      default: throw new Fail(`unknown option: ${arg}`);
    }
  }
  if (opts.usage) {
    const toolOnly = [];
    if (opts.tools) toolOnly.push("--tool");
    if (opts.errorsOnly) toolOnly.push("--errors-only");
    if (opts.includeArgs) toolOnly.push("--args");
    if (opts.includeDetails) toolOnly.push("--details");
    if (opts.argBytes !== DEFAULT_ARG_BYTES) toolOnly.push("--arg-bytes");
    if (opts.allowDangling) toolOnly.push("--allow-dangling");
    if (toolOnly.length) {
      throw new Fail(`${toolOnly.join(", ")} select on tool-call records, not message records`
        + " (drop --usage, or drop the option)");
    }
  }
  return opts;
}

function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function resolveSessionDir(explicit) {
  if (explicit !== undefined) {
    const path = resolve(explicit);
    if (!existsSync(path)) throw new Fail(`session dir not found: ${path}`);
    if (!isDirectory(path)) throw new Fail(`--dir expects a directory of .jsonl files, got a file: ${path}`);
    return path;
  }
  const candidates = [
    process.env.PI_CODING_AGENT_SESSION_DIR,
    join(homedir(), ".local/state/pi/sessions"),
    join(homedir(), ".pi/agent/sessions"),
  ].filter((candidate) => typeof candidate === "string" && candidate.length > 0);
  for (const candidate of candidates) {
    if (isDirectory(candidate)) return resolve(candidate);
  }
  throw new Fail(`no session dir found (tried ${candidates.join(", ")}); pass --dir`);
}

/**
 * Whether a file cannot possibly contain a record inside the cutoff. Sound
 * because session files are only ever appended to; the slack in
 * MTIME_SLACK_MS is what makes a copied, restored, or clock-shifted file safe —
 * it is read rather than skipped. Only valid with `--since`.
 */
function olderThanCutoff(file, since) {
  let mtimeMs;
  try {
    mtimeMs = statSync(file).mtimeMs;
  } catch {
    return false; // unreadable metadata: read the file and let it fail loudly
  }
  return mtimeMs + MTIME_SLACK_MS < since.getTime();
}

// Session files are named `<ISO-ish timestamp>_<id>.jsonl`. The session dir
// also holds other JSONL the review extension writes (e.g. review/usage.jsonl),
// which is not a session log; matching the timestamp prefix keeps those out
// instead of failing the whole scan on a missing session header.
const SESSION_FILE_RE = /^\d{4}-\d{2}-\d{2}T/;

/** Recursively collect session files; pi nests them by cwd in some layouts. */
function listSessionFiles(dir) {
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...listSessionFiles(path));
    else if (entry.name.endsWith(".jsonl") && SESSION_FILE_RE.test(entry.name)) found.push(path);
  }
  return found.sort();
}

/** Whether the file ends in a newline — a partial trailing line means a live writer. */
function endsWithNewline(file) {
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    if (size === 0) return true;
    const buffer = Buffer.alloc(1);
    readSync(fd, buffer, 0, 1, size - 1);
    return buffer[0] === 0x0a;
  } finally {
    closeSync(fd);
  }
}

/** Recursively clip long strings so args/details stay bounded without changing shape. */
function clipStrings(value, max) {
  if (typeof value === "string") return value.length > max ? `${value.slice(0, max)}…` : value;
  if (Array.isArray(value)) return value.map((item) => clipStrings(item, max));
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = clipStrings(item, max);
    return out;
  }
  return value;
}

/** Copy only the numbers that exist, so absent usage keys stay absent. */
function copyUsage(target, usage) {
  for (const key of USAGE_TOKEN_KEYS) {
    if (typeof usage[key] === "number") target[key] = usage[key];
  }
  if (typeof usage.totalTokens === "number") target.total = usage.totalTokens;
  if (usage.cost && typeof usage.cost.total === "number") target.cost = usage.cost.total;
}

function passes(record, opts) {
  if (opts.tools && !opts.tools.has(record.tool)) return false;
  if (opts.errorsOnly && record.ok !== false) return false;
  if (opts.session) {
    const session = record.session ?? "";
    if (session !== opts.session && !session.startsWith(opts.session)) return false;
  }
  if (opts.project) {
    const project = record.project ?? "";
    if (project !== opts.project && !project.startsWith(opts.project + sep)) return false;
  }
  if (opts.since) {
    if (!record.ts || new Date(record.ts).getTime() < opts.since.getTime()) return false;
  }
  return true;
}

/** Assemble one --usage record; only fields that exist are emitted. */
function buildUsageRecord(f) {
  const record = { ts: f.ts, session: f.session, project: f.project, kind: f.kind };
  if (f.model !== undefined) record.model = f.model;
  if (f.provider !== undefined) record.provider = f.provider;
  if (f.api !== undefined) record.api = f.api;
  if (f.op !== undefined) record.op = f.op;
  if (typeof f.tokensBefore === "number") record.tokensBefore = f.tokensBefore;
  if (typeof f.outcome === "string") record.outcome = f.outcome;
  if (typeof f.reason === "string") record.reason = f.reason;
  if (typeof f.fromExtension === "boolean") record.fromExtension = f.fromExtension;
  if (typeof f.fallbackReason === "string") record.fallbackReason = f.fallbackReason;
  if (typeof f.durationMs === "number") record.durationMs = f.durationMs;
  if (typeof f.cacheHitRatio === "number") record.cacheHitRatio = f.cacheHitRatio;
  if (f.timings && typeof f.timings === "object") record.timings = f.timings;
  if (f.usage) copyUsage(record, f.usage);
  if (typeof f.calls === "number") record.calls = f.calls;
  if (typeof f.stop === "string") record.stop = f.stop;
  if (typeof f.errorMessage === "string" && f.errorMessage.trim()) {
    record.err = f.errorMessage.replace(/\s+/g, " ").trim().slice(0, ERR_MAX_CHARS);
  }
  return record;
}

async function processFile(file, opts, out, stats) {
  const trailingComplete = endsWithNewline(file);
  const lines = createInterface({ input: createReadStream(file, "utf8"), crlfDelay: Infinity });

  let lineNo = 0;
  let headerSeen = false;
  let sessionId;
  let project;
  let msgIndex = 0;
  let lastModel;
  let lastProvider;
  const seenCalls = new Set();
  const calls = new Map();
  const order = [];

  /** --usage streams straight out: there is no join to wait for, so memory stays flat. */
  const emitUsage = (fields) => {
    const record = buildUsageRecord(fields);
    if (passes(record, opts)) {
      out.write(`${JSON.stringify(record)}\n`);
      stats.emitted += 1;
    }
  };

  for await (const line of lines) {
    lineNo += 1;
    if (line.trim() === "") continue;

    let entry;
    try {
      entry = JSON.parse(line);
    } catch (error) {
      const hint = trailingComplete ? "" : " (file does not end with a newline; a session may still be writing it)";
      throw new Fail(`${file}:${lineNo}: invalid JSON: ${error.message}${hint}`);
    }

    if (!headerSeen) {
      if (entry?.type !== "session") {
        throw new Fail(`${file}:${lineNo}: expected a session header first, got type "${entry?.type}"`);
      }
      if (entry.version !== SESSION_VERSION) {
        throw new Fail(`${file}:${lineNo}: unsupported session version ${entry.version} (expected ${SESSION_VERSION})`);
      }
      sessionId = typeof entry.id === "string" ? entry.id : basename(file);
      project = typeof entry.cwd === "string" ? entry.cwd : undefined;
      headerSeen = true;
      continue;
    }

    // Usage accounting is not a message; pi stamps model on it, or inherits the
    // last one seen in the file when it does not.
    if (entry?.type === "usage") {
      if (opts.usage) {
        if (!entry.usage || typeof entry.usage !== "object") {
          throw new Fail(`${file}:${lineNo}: usage entry carries no usage object`);
        }
        emitUsage({
          ts: entry.timestamp, session: sessionId, project, kind: "usage",
          model: typeof entry.model === "string" ? entry.model : lastModel,
          provider: typeof entry.provider === "string" ? entry.provider : lastProvider,
          op: typeof entry.kind === "string" ? entry.kind : undefined,
          usage: entry.usage,
        });
      }
      continue;
    }

    // The compaction extension writes its measurements as a hidden custom
    // entry; surface it beside the compaction row it describes, without the
    // token counts (the compaction row already carries them).
    if (entry?.type === "custom" && entry.customType === "compaction-stats") {
      if (opts.usage && entry.data && typeof entry.data === "object") {
        const d = entry.data;
        emitUsage({
          ts: entry.timestamp, session: sessionId, project, kind: "compaction_stats",
          model: typeof d.model === "string" ? d.model : lastModel,
          provider: typeof d.provider === "string" ? d.provider : lastProvider,
          outcome: d.outcome, reason: d.reason, fromExtension: d.fromExtension,
          fallbackReason: d.fallbackReason, durationMs: d.durationMs,
          tokensBefore: d.tokensBefore, cacheHitRatio: d.usage?.cacheHitRatio,
          timings: d.timings,
        });
      }
      continue;
    }

    if (entry?.type === "compaction") {
      if (opts.usage && entry.usage && typeof entry.usage === "object") {
        emitUsage({
          ts: entry.timestamp, session: sessionId, project, kind: "compaction",
          model: lastModel, provider: lastProvider,
          tokensBefore: entry.tokensBefore, usage: entry.usage,
        });
      }
      continue;
    }

    if (entry?.type === "model_change") {
      if (typeof entry.modelId === "string") lastModel = entry.modelId;
      if (typeof entry.provider === "string") lastProvider = entry.provider;
      continue;
    }

    if (entry?.type !== "message") continue;
    const message = entry.message;
    if (!message || typeof message !== "object") continue;

    if (message.role === "assistant") {
      if (!Array.isArray(message.content)) {
        throw new Fail(`${file}:${lineNo}: assistant message content is not an array`);
      }
      msgIndex += 1;
      const ts = typeof entry.timestamp === "string" ? entry.timestamp : undefined;
      if (typeof message.model === "string") lastModel = message.model;
      if (typeof message.provider === "string") lastProvider = message.provider;

      if (opts.usage) {
        emitUsage({
          ts, session: sessionId, project, kind: "assistant",
          model: typeof message.model === "string" ? message.model : lastModel,
          provider: typeof message.provider === "string" ? message.provider : lastProvider,
          api: typeof message.api === "string" ? message.api : undefined,
          usage: message.usage && typeof message.usage === "object" ? message.usage : undefined,
          calls: message.content.filter((block) => block?.type === "toolCall").length,
          stop: message.stopReason,
          errorMessage: message.errorMessage,
        });
        continue;
      }
      for (const block of message.content) {
        if (!block || block.type !== "toolCall") continue;
        if (typeof block.id !== "string" || typeof block.name !== "string") {
          throw new Fail(`${file}:${lineNo}: malformed toolCall (missing string id or name)`);
        }
        if (seenCalls.has(block.id)) {
          throw new Fail(`${file}:${lineNo}: duplicate toolCall id ${block.id}`);
        }
        seenCalls.add(block.id);
        const record = {
          ...(ts !== undefined ? { ts } : {}),
          session: sessionId,
          project,
          tool: block.name,
          ok: null,
          bytes: null,
          msg: msgIndex,
        };
        if (opts.includeArgs && block.arguments !== undefined) {
          record.args = clipStrings(block.arguments, opts.argBytes);
        }
        calls.set(block.id, record);
        order.push(record);
      }
      continue;
    }

    if (message.role === "toolResult" && !opts.usage) {
      const id = message.toolCallId;
      if (typeof id !== "string") {
        throw new Fail(`${file}:${lineNo}: toolResult is missing a string toolCallId`);
      }
      if (!seenCalls.has(id)) {
        if (opts.allowDangling) continue;
        throw new Fail(`${file}:${lineNo}: toolResult references unknown toolCallId ${id}`);
      }
      const record = calls.get(id);
      record.ok = message.isError === true ? false : true;
      record.bytes = Buffer.byteLength(JSON.stringify(message.content ?? []), "utf8");
      if (record.ok === false && Array.isArray(message.content)) {
        const text = message.content.find((block) => block && block.type === "text")?.text;
        if (typeof text === "string" && text.trim()) {
          record.err = text.replace(/\s+/g, " ").trim().slice(0, ERR_MAX_CHARS);
        }
      }
      if (opts.includeDetails && message.details !== undefined) {
        record.details = clipStrings(message.details, opts.argBytes);
      }
    }
  }

  if (!headerSeen) throw new Fail(`${file}: missing session header`);

  for (const record of order) {
    if (passes(record, opts)) {
      out.write(`${JSON.stringify(record)}\n`);
      stats.emitted += 1;
    }
  }
}

async function main() {
  // Piping into `head`/`jq` closes stdout early; that is a normal exit, not a crash.
  process.stdout.on("error", (error) => {
    if (error && error.code === "EPIPE") process.exit(0);
    throw error;
  });
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(USAGE);
    return;
  }
  const dir = resolveSessionDir(opts.dir);
  const files = listSessionFiles(dir);
  if (files.length === 0) throw new Fail(`no .jsonl session files under ${dir}`);
  const started = performance.now();
  const stats = { emitted: 0, skipped: 0 };
  for (const file of files) {
    if (opts.since && olderThanCutoff(file, opts.since)) {
      stats.skipped += 1;
      continue;
    }
    await processFile(file, opts, process.stdout, stats);
  }
  if (opts.stats) {
    process.stderr.write(
      `session-report: ${files.length - stats.skipped} file(s) read, ${stats.skipped} skipped by mtime, `
      + `${stats.emitted} ${opts.usage ? "usage" : "tool-call"} record(s) in ${Math.round(performance.now() - started)}ms\n`,
    );
  }
}

main().catch((error) => {
  process.stderr.write(`session-report: ${error instanceof Fail ? error.message : (error?.stack ?? String(error))}\n`);
  process.exit(2);
});
