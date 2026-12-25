# Memory

Project-scoped notes for the agent and the human, stored outside the
repository under the Pi agent directory:

```
<agent-dir>/memory/projects/<sanitized-repo-basename>-<hash8>/<note>.md
```

The project key is the realpath of the nearest ancestor containing `.git` (or
the working directory's realpath outside git), so every subdirectory and Pi
session in the same checkout shares one memory store.

## Agent tool

One `memory` tool with actions:

| Action | Purpose |
| --- | --- |
| `list` | List note names, titles, tags, and body sizes. |
| `read` | Read one note's title, tags, timestamps, and body. |
| `search` | Case-insensitive search over name, title, tags, and body, with optional exact tag filter. |
| `write` | Create a new note, or replace an existing one only with `force: true`. |
| `append` | Create a note or append text to an existing note without replacing it. |
| `delete` | Delete a note file. |

Notes are Markdown with frontmatter:

```markdown
---
title: "Build gotchas"
tags: ["build", "mise"]
updated: "2026-01-01T00:00:00.000Z"
---

Body text.
```

Notes use lowercase slug filenames (`build-gotchas` or `build-gotchas.md`;
letters, digits, `.`, `_`, `-`; max 64 chars) and a 20 KiB body cap.

### Replace guard

`write` to an existing non-empty note without `force: true` returns an error
reporting the existing and proposed byte counts plus the delta, and points at
`append`. This makes accidental shrinking or silent replacement explicit.
`append` needs no force; `delete` is a separate action. Writes are serialized
through Pi's file mutation queue and applied atomically via temp file + rename.

Prompt guidance asks the model to save non-obvious project gotchas and
architecture decisions, and to check `list`/`search` before duplicating notes.

## Human command

`/memory` opens a picker for the current project's notes with **View**, **Edit**,
and **Delete** actions (there is no create action). Edit opens the full note,
including frontmatter, in Pi's editor and validates it before saving; Delete
asks for confirmation. View uses a scrollable component so long notes are
readable.

`/memory` needs interactive UI. Non-interactive sessions can use the `memory`
tool or list the files directly.

## Limitations

- Memory is project-global, not session- or branch-scoped. `/tree` and `/fork`
  do not roll memory back; rollback is a separate follow-up.
- There is no full-text index; search scans the small set of files on demand.
- Concurrent Pi processes share the directory; last write wins across
  processes (writes are atomic, never torn).
- Fish and Terraform are not relevant here; see the index extension for its
  own language limits.

## Credits

Derived from [tontinton/maki `plugins/memory/init.lua`](https://github.com/tontinton/maki/blob/main/plugins/memory/init.lua) (MIT, Copyright (c) 2026 Tony Solomonik) — rewritten as an extension-only TypeScript memory tool and picker with atomic file-backed notes, a size-delta replace guard, and no branch-rollback storage.
