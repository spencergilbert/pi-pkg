---
name: commit
description: Commit the current changes with a message that matches the repository's own conventions. Use when asked to commit, describe, or land changes, or when writing a commit message.
compatibility: Needs `jj` or `git` on PATH.
---

# Commit

Commit the current changes. Take the message format from the repository, not from a convention you already know.

## Find the tool

`jj root` succeeds → use `jj`, even when `.git` sits beside `.jj`. A colocated repository answers both probes, and `git commit` there acts behind jj's back: it commits the index, leaves the working-copy changes behind, and hands jj a moved HEAD to import.

Otherwise `git rev-parse --is-inside-work-tree` prints `true` → use `git`. Anything else — a non-zero exit, or `false` from a bare repository — means there is no working tree to commit: say so rather than running `git init` or `jj git init`.

## Find the style

Use the first source below that answers the question, and do not fall back on Conventional Commits or any other well-known convention when none of them does.

1. **The request** — anything stated, however it was phrased or invoked.
2. **Project guidance** — `AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING*`, `git config --get commit.template`, or a `commit-msg` hook (`core.hooksPath`, else `.git/hooks/`). Only `git` runs hooks; under `jj` a hook is documentation, not enforcement.
3. **Observed history** — `git log --format=%s -n 50`, or under `jj` `jj log -n 50 --no-graph -T 'description.first_line() ++ "\n"'`. Copy subject structure, capitalization, tense, scope or `[type/name]`-style prefixes, whether bodies appear and how they wrap, and which trailers appear.
4. **Nothing above answered it** — a fresh repository, or history with no descriptions: ask for guidance. Do not invent a convention.

## Make the commit

- **Read the change set** — `git status --short` with `git diff` (and `--cached`); under `jj`, `jj diff`.
- **Stage by path** (git) — `git add <paths>`, not `-A`, which sweeps in files the change never meant.
- **Commit** (git) — `git commit -m "<subject>"`, one more `-m` per body paragraph.
- **Commit** (jj) — `jj commit -m "<subject>" <paths>`, one more `-m` per body paragraph. Everything in `@` is the change set and there is no index, so paths left out stay behind in the new working copy; name no paths to commit all of `@`, or use `jj describe -m` when the change should keep being edited instead of finalized.
- **Always pass `-m`** — bare `git commit` or `jj describe` opens `$EDITOR` and waits for you.
- **Then read back what you wrote** — `git log -1 --format=%B`, or `jj log -r @- --no-graph -T description` after `jj commit` (`-r @` after `jj describe`).

## Defaults

The request overrides every one of these.

- Commit only: no push, publish, rebase, or pull request.
- Commit only the files this change is about. If a file's place in it is unclear, ask before including it.
- **Trailers and signatures follow the repository.** Copy `Signed-off-by`, `Change-Id`, or a breaking-change footer when its history or instructions have them, and add none it does not. Do not pass `-S`/`--gpg-sign` on your own initiative — `commit.gpgSign` and `format.signOff` decide whether a change is signed. Under `jj`, signing happens when a commit is pushed (`signing.behavior`), not when it is created, so there is no per-commit flag and nothing to configure for a local commit.
