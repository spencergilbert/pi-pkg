# Question

Structured, model-callable questions for interactive Pi sessions.

## Usage

The model calls the `ask_user` tool when it needs a decision from you. There
is no slash command or keybinding; the human interacts only with the prompt
the tool opens.

- Ask one question for a simple option list, or multiple questions for a
  tabbed flow with a Submit step.
- Every question is single-select. Options have a label and an optional
  description; each question also offers a free-text `Other` answer unless
  `allowOther: false`.
- Answers return to the model in question order, with selected values and
  custom text preserved in the tool result and session transcript.

```json
{
  "questions": [
    {
      "id": "scope",
      "label": "Scope",
      "prompt": "Which scope should this change cover?",
      "options": [
        { "value": "keep", "label": "Keep existing", "description": "Only touch the new part" },
        { "value": "replace", "label": "Replace all" }
      ]
    }
  ]
}
```

## Limits

- **TUI only**: non-interactive sessions (`print`, `json`, `rpc`) return an
  error instead of opening a prompt.
- **Model only**: registered with `exposure: "model-only"` and never callable
  from codemode or other tools.
- **Sequential**: runs alone so it never competes for TUI input focus.
- **Subagents**: `ask_user` is stripped from effective subagent child tools;
  children return uncertainty to the parent instead.
- **Validation**: questions need unique non-empty IDs, non-empty prompts, and
  at least one option with a unique non-empty value and non-empty label.
  Blank labels default to `Q1`, `Q2`, ...; `allowOther` defaults to `true`.

## Credits

Derived from [earendil-works/pi `packages/coding-agent/examples/extensions/questionnaire.ts`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/examples/extensions/questionnaire.ts) (MIT, Copyright (c) 2026 Earendil Inc.) — hardened the tabbed single-select questionnaire into a model-only `ask_user` tool with injected keybindings, focused inline editor and width-safe rendering, blocked question status, input validation, abort handling, and subagent stripping.
