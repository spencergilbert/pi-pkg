# Index

Read-only `index` tool that returns a compact skeleton of one source file:
imports, type definitions, class and function signatures, and the line range
of each item and top-level member.

```
index({ path: "src/router.ts" })
```

Use it before `read` to locate the parts of a file you need, then read only the
targeted range. It does not override or replace Pi's built-in `read` tool.

## Languages

Supported in this pass:

- Go
- JavaScript (`.js`, `.jsx`, `.mjs`, `.cjs`)
- TypeScript (`.ts`, `.mts`, `.cts`) and TSX (`.tsx`)
- Python (`.py`, `.pyi`)
- Bash (`.sh`, `.bash`, common `.bash*` dotfiles)

The grammars come from `tree-sitter-wasms` and are loaded lazily on first use.
Files in other languages return an unsupported-language error telling the
model to use `read`; Fish and Terraform/HCL are intentionally outside this
first pass.

## Behavior and limits

- One file per call; directories and missing files are errors.
- Files over 2 MB, binary files, files with syntax errors, and unreadable files
  return an error directing the model to `read` instead.
- Output is capped at 400 lines and 240 characters per signature; truncation is
  explicit.
- Multiline signatures are folded onto one line, and bodies are omitted.
- Every entry carries an inclusive `[start-end]` (or `[line]`) range.
- Prompt guidance is attached through the tool definition; there is no
  `read` override.

## Credits

Derived from [tontinton/maki `plugins/index/indexer.lua`](https://github.com/tontinton/maki/blob/main/plugins/index/indexer.lua) (MIT, Copyright (c) 2026 Tony Solomonik) — rewritten as a Pi extension-only TypeScript tool on web-tree-sitter, with a smaller initial language set, line-range output caps, and explicit fallback errors.
