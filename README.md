# pi-pkg

Personal [Pi](https://pi.dev) package — extensions, skills, prompts, and themes.

## Extensions

- [goal.ts](./extensions/goal.ts) - long-running objective mode with automatic continuation.
- [loop](./extensions/loop/index.ts) - durable request contract with criteria, evidence, and a keep-going loop until human review.
- [notify.ts](./extensions/notify.ts) - sends a native terminal notification (OSC 777) when Pi settles, naming the session and a snippet of the final response.
- [checkpoint.ts](./extensions/checkpoint.ts) - snapshots the working copy at the start of each prompt and restores file contents on /tree navigation.

## Prompts

- [plan](./prompts/plan.md) - lightweight discussion and planning mode for exploring a topic before doing any work.

## Skills

- [commit](./skills/commit/README.md) - commit changes with a message matching the repository's own conventions.
- [github](./skills/github/README.md) - use the `gh` CLI when interacting with GitHub.
- [gitlab](./skills/gitlab/README.md) - use the `glab` CLI when interacting with GitLab.
- [kagi](./skills/kagi/README.md) - web search and extraction via the Kagi API.
- [tangled](./skills/tangled/README.md) - use the `tg` CLI when interacting with Tangled.
