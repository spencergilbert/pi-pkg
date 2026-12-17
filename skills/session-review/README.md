# session-review

Reviews Pi session logs for real usage patterns — tool friction, token/cost trends, aborts, compaction behavior — and turns them into evidence-backed improvement proposals for the harness, prompts, skills, and tools. Explicitly invoked only; the model will not load it on its own.

## Use

Ask Pi to analyze your sessions ("how has the agent been working?", "audit tool usage", "trend tokens and cost"). The skill loads `SKILL.md`, which drives `scripts/session-report.mjs` — a normalizer, not an analyzer: it streams Pi's v3 session JSONL as JSONL and leaves all grouping to `jq`.

Two record types, one at a time:

```bash
scripts/session-report.mjs --since 30d          # one row per tool call (friction questions)
scripts/session-report.mjs --since 30d --usage  # one row per usage event (money questions)
```

Run scripts relative to the skill directory. Full option list: `--help`.

## Requirements

- Node.js (no dependencies; the script uses only built-in modules).
- `jq` for the recipes in `SKILL.md` and `references/usage-records.md`.
- Session logs where Pi writes them: `$PI_CODING_AGENT_SESSION_DIR`, else `~/.local/state/pi/sessions`, else `~/.pi/agent/sessions`. Override with `--dir`.

## Notes

- The script fails loudly (exit 2, `file:line`) on malformed input rather than guessing, so a broken session file stops the scan instead of silently skewing counts. One known strictness: a session where the provider reused a tool-call id across requests aborts the tool-call scan with `duplicate toolCall id` — that is the file, not the script.
- `--usage` also surfaces `compaction_stats` rows: the hidden `compaction-stats` session entries the `compaction` extension writes (outcome, takeover flag, fallback reason, duration, cache-hit ratio). They carry no token counts — the matching `compaction` row accounts for the money — so summing `total` across rows never double-counts. Recipes for takeover rate and cache hit are in `references/usage-records.md`.
- `--since` skips whole files by mtime (session files are append-only, so nothing newer can hide in an old file), and `--usage` streams, so both stay cheap over long histories.
