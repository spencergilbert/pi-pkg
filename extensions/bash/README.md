# Bash

Guides the model to use bash for shell work — git, build, test, process, and
file-management commands — while preserving Pi's built-in bash implementation.

## Prompt metadata

The extension registers `bash` again using `createBashTool()`, so execution,
parameters, output schema, truncation, rendering, temp output files, codemode
behavior, and the session's configured `shellPath`/`shellCommandPrefix` stay
intact. It replaces only the prompt metadata:

- The misleading snippet `Execute bash commands (ls, grep, find, etc.)` is
  replaced with `Run git, build, test, process, and file-management commands`.
- The built-in `PI_*` environment guideline is kept explicitly, and one generic
  guideline says to prefer dedicated file tools when they are active. It does
  not name `find`, `ls`, or other tools that may be disabled.
- The long built-in description (truncation, temp output, timeout) is unchanged.

## Post-call notes

After a top-level `bash` call, a conservative detector parses the command with
the same `tree-sitter-wasms` Bash grammar used by `index`. Plain file-ish
commands get one concise note prepended to the result when the matching tool is
active:

```text
[Use dedicated tools for files, not bash: the read tool instead of cat. The command still ran.]
```

Recognized commands:

- `cat`, `head`, `tail`, and `sed -n` (numeric print range only) → `read`;
  numeric flags such as `head -20` are allowed only for `head`/`tail`.
- Plain `grep`/`rg` with maki's conservative flag allowlist → `grep`;
  quoted option words are checked as options.
- `cmd | head`, `head -n N`, and `head -N` limit sinks.
- Glue that does no file work itself: `echo`, `cd`, comments, bare assignments,
  and non-writing redirects (including `2>/dev/null` and fd duplications such as
  `2>&1`; write redirects are rejected, with only exact `/dev/null` allowed).

No note is added for real pipelines, write redirects, command or process
substitutions, heredocs/herestrings, compound blocks/functions, unknown flags,
parse errors, inactive target tools, or nested calls from codemode
(`parentToolCallId`). Conservative misses are intentional; the command still
runs and the note is only guidance, not a security boundary.

When a note is added, `details`, `structuredContent`, and `isError` are
returned unchanged, so codemode callers and error rendering keep their existing
behavior.

## Credits

Derived from [tontinton/maki `plugins/bash/init.lua`](https://github.com/tontinton/maki/blob/main/plugins/bash/init.lua) (MIT, Copyright (c) 2026 Tony Solomonik) — ported the conservative file-tool allowlist/glue detector and post-call note to a Pi extension that delegates bash execution to Pi's `createBashTool` and preserves result metadata.
