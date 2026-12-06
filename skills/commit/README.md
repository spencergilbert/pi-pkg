# commit — setup

`SKILL.md` in this directory is the whole skill: instructions, no scripts. The commit-style rule lives there instead of in always-loaded project instructions, so Pi reads it only when it is about to commit — while still taking `AGENTS.md` (including a `## Commit format` section) as its first source of style.

## Requirements

One of `jj` or `git` has to be on `PATH`:

```bash
command -v jj || command -v git
```

Nothing to install, authenticate, or configure for the skill itself — it runs read-only inspection commands and one commit command.

`jj` wins when both are present, which is the case in any colocated repository. That order matters: `git commit` in a colocated workspace commits the index, leaves the working-copy changes behind, and moves HEAD where jj does not expect it, so the commit is made with `jj commit` or `jj describe` instead. The same path covers a workspace with no `.git` at all — jj's own store, no git working tree — and with neither tool inside a repository the skill says so rather than initializing one.

## Use

Ask for a commit in ordinary words — "let's commit this work" — and Pi loads the skill from its description. `/skill:commit` forces the load when it doesn't. Anything you say alongside the request outranks everything the skill contains, including which files belong in the commit.

## Setting a repo's style

The skill has no message format of its own. It reads, in order: the request, project guidance (`AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING*`, `git config --get commit.template`, or a `commit-msg` hook under `core.hooksPath`), the last 50 subjects in history (`git log --format=%s -n 50`, or `jj log -n 50 --no-graph -T 'description.first_line() ++ "\n"'`). With nothing to read — a fresh repository, or history whose changes carry no descriptions — it asks rather than guessing.

To pin the style, add this section to the `AGENTS.md` at the root of that repository — the same file Pi already loads as project instructions, so the skill reads it with no further setup:

```markdown
## Commit format

Use `[type/name] Message`, the artifact path as the scope:
`[extensions/goal] Add a token budget to goal continuation`.
```

## Troubleshooting

- **`name "commit" collision` under `[Skill conflicts]` in Pi's startup diagnostics** — two skills claim the name and the first discovered wins; rename or remove one source.
- **`skill path does not exist`** — a `pi.skills` entry points somewhere that isn't there. Relative paths resolve from the settings file that declares them.
- **`/skill:commit` is absent from the command list** — skill commands need `enableSkillCommands` in settings; typing it still works. Run `/reload` after editing a skill.
- **Commit came out unsigned where its history is signed** — the skill never passes `-S`/`--gpg-sign`, so signing is whatever the configuration says: `git config --get commit.gpgSign`. Fix it there, or ask for the signature in the request. The same goes for a missing `Signed-off-by` (git's `format.signOff`, a DCO line rather than a signature) and for `Change-Id` and other trailers, which the skill adds only to repositories whose history already carries them.
- **Nothing is signed even though the repository requires it, under jj** — jj signs at push time, not when the commit is created, so a local `jj commit` is expected to be unsigned. `signing.behavior` (`drop`, `keep`, or `own`) and `signing.backend` decide what `jj git push` does; a signature on the created commit is not a thing to ask the skill for.
- **A commit landed with `git` in a colocated jj repo** — the skill picks `jj` whenever `jj root` succeeds, so this means jj was bypassed. Nothing is lost: the next jj command imports the moved HEAD as an ordinary commit and rewrites the working-copy change onto it, so the message is now on `@-`, whatever `git` did not stage stays in `@`, and work continues from there with `jj describe -m` or `jj new`. `jj undo` reverts the import if it was the last operation.

## Credits

Inspired by [mitsuhiko/agent-stuff `skills/commit/SKILL.md`](https://github.com/mitsuhiko/agent-stuff/blob/main/skills/commit/SKILL.md) (Apache-2.0) — keeps the read-the-repo-then-commit shape; drops the prescribed Conventional Commits format in favour of project instructions and observed history, and leaves signing and trailers to repository configuration.
