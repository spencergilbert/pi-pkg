# pi-pkg

Personal [Pi](https://pi.dev) package — extensions, skills, prompts, and themes.

## Extensions

- [checkpoint.ts](./extensions/checkpoint.ts) - snapshots the working copy at the start of each prompt and restores file contents on /tree navigation.
- [compaction.ts](./extensions/compaction.ts) - reuses the provider prompt cache for compaction summaries and measures every compaction.
- [index](./extensions/index/README.md) - outlines a source file's imports, types, signatures, and line ranges before targeted reads.
- [loop](./extensions/loop/index.ts) - durable request contract with criteria, evidence, and a keep-going loop until human review.
- [memory](./extensions/memory/README.md) - project-scoped notes with tags, search, safe replacement, and a view/edit/delete picker.
- [notify.ts](./extensions/notify.ts) - sends a native terminal notification (OSC 777) when Pi settles, naming the session and a snippet of the final response.
- [review](./extensions/review/index.ts) - reviews the change set since a baseline in a separate, read-only process, against what was asked.

## Prompts

- [plan](./prompts/plan.md) - lightweight discussion and planning mode that hands the agreed plan to `/loop` when the work is big enough to drift.

## Skills

- [commit](./skills/commit/README.md) - commit changes under `git` or `jj` with a message matching the repository's own conventions.
- [github](./skills/github/README.md) - use the `gh` CLI when interacting with GitHub.
- [gitlab](./skills/gitlab/README.md) - use the `glab` CLI when interacting with GitLab.
- [session-review](./skills/session-review/README.md) - analyze Pi session logs for tool friction, token/cost trends, and compaction behavior, with evidence-backed proposals.
- [tangled](./skills/tangled/README.md) - use the `tg` CLI when interacting with Tangled.
