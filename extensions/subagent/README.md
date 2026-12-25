# Subagent

Delegate work to specialized child agents with isolated context windows.

## Agents

The extension merges agents from three places, with later sources overriding
earlier ones by name:

1. **Bundled** — `extensions/subagent/agents/` (currently `explorer`).
2. **User** — `$PI_CODING_AGENT_DIR/agents` (defaults to `~/.pi/agent/agents`).
3. **Project** — the nearest `.pi/agents`, loaded only when the project is trusted.

Agent files are Markdown with YAML frontmatter:

```markdown
---
name: explorer
description: Read-only codebase search that returns a bounded summary.
tools: read, grep, find, ls, index
model: deepseek/deepseek-flash
thinking: low
---

System prompt for the child agent.
```

`name` and `description` are required. `tools`, `model`, and `thinking` are
optional; `tools` accepts either a comma-separated string or a YAML array. An
agent without `model` inherits the parent's model; thinking is inherited only
when the model is inherited too. A brief, capped roster of active agents is
injected into the system prompt so the model can choose one without guessing.
Project agents are omitted from the roster unless the project is trusted.

### Bundled `explorer`

`explorer` uses `deepseek/deepseek-flash` at `low` thinking with `read`, `grep`,
`find`, `ls`, and `index` only. It cannot run bash or modify files. If Pi does
not accept an extension tool such as `index` in a child, remove `index` from
`agents/explorer.md` and it falls back to the built-in read/search tools. The
child still loads Pi's extensions, so the model must be available in the
consumer's model store (enable `deepseek/deepseek-flash` in `enabledModels`).

## Modes

The tool is foreground-only and supports three modes:

- **Single**: `subagent({ agent: "explorer", task: "Find the router" })`
- **Parallel**: `subagent({ tasks: [{ agent, task }, ...] })` — up to 8 tasks, 4 concurrent.
- **Chain**: `subagent({ chain: [{ agent, task }, ...] })` — `{previous}` in a step's task is replaced with the prior step's final output.

Aborts propagate to children as `SIGTERM`, followed by `SIGKILL` after 5 seconds.
Per-task output is truncated, with full output kept in tool details.

## Sessions and resume

Children are spawned with a generated `--session-id` and
`--session-dir <session base>/subagent/`, where the base comes from the live
session manager (`--session-dir`, `sessionDir`, or `PI_CODING_AGENT_SESSION_DIR`,
else Pi's default), keeping children separate from the human's `/resume`
sessions. Files are retained; nothing prunes them in this phase.

Tool results include `sessionId` and `sessionFile` in `details.results[]` and a
session line in the text result. To continue a single child session, pass the
session path or id back as `resume` with the same `agent` and a follow-up
`task`:

```text
subagent({ agent: "explorer", task: "Now trace its callers", resume: "<sessionFile>" })
```

Only child sessions under the subagent session directory are accepted: pass an
id from that directory or a path whose realpath stays inside it (parent or
unrelated session files are rejected). The resumed child appends to the same
session and only new usage is counted. If you prefer to resume manually:

```sh
pi --session <sessionFile>
```

## Usage accounting

Child assistant-message usage is recorded in the parent with
`pi.appendUsage({ kind: "subagent", provider, model, usage, note: agentName })`,
once per provider/model/task. The footer, `/session`, and per-model breakdown
therefore include delegated spend without double-counting resumed history or
parallel tasks. Per-task totals stay in tool details for the renderer.

## Limits and guards

- **Tool ceiling**: a child's effective tools are the intersection of its
  declared tools and the parent session's active tools, with `subagent` and
  `ask_user` stripped. It can never gain a tool the parent does not have active. When the
  effective set contains no `codemode`, `tool_search`, or MCP/resource tool,
  the child is spawned with `--no-mcp` so MCP cannot auto-activate extra reach.
  Requested tools unavailable in the parent are dropped and listed in
  `details.results[].droppedTools`.
- **Depth guard**: `PI_SUBAGENT_DEPTH` starts at 0; children receive depth + 1.
  The limit is fixed at 1 (`subagent` is always stripped from child tools), so
  a child never delegates further; nested delegation is not enabled in phase 1.
- **Trust**: project agents are discovered and listed only when the project is
  trusted. Children do not inherit project trust (`--approve` is not passed).
- **Permissions**: tool restriction is not a sandbox. A child with `bash`
  still runs with the invoking user's OS permissions; the ceiling only caps
  which tools are declared.

## Troubleshooting

- **Unknown model**: enable `deepseek/deepseek-flash` for `explorer` or override
  `model` in a user/project agent.
- **Agent missing from roster**: check frontmatter requires both `name` and
  `description`; for project agents, trust the project first.
- **`explorer` lost `find`/`ls`/`index`**: those tools were not active in the
  parent session; the ceiling kept only the intersection.
- **Resume cannot find the session**: pass an absolute session file path or an
  id present under `<session base>/subagent/`.

## Credits

Derived from [earendil-works/pi `packages/coding-agent/examples/extensions/subagent/index.ts`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/examples/extensions/subagent/index.ts) (MIT, Copyright (c) 2026 Earendil Inc.) — modularized into discovery, roster, runner, session, usage, and UI modules; added persistent child sessions and resume, parent usage accounting, a depth guard, bundled agents, and a parent-active tool ceiling.

Derived from [earendil-works/pi `packages/coding-agent/examples/extensions/subagent/agents.ts`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/examples/extensions/subagent/agents.ts) (MIT, Copyright (c) 2026 Earendil Inc.) — added bundled agents, optional `thinking`, and trust-gated project discovery.
