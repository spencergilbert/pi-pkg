# Changelog

All notable changes to pi-pkg are documented here. Versions match the Git tags.

## Unreleased

* Added the `review` extension: `/review [ref]` reviews the change set between a baseline and the working copy in a separate `pi --mode json` process with no `.pi` extensions, no MCP, and only `read`/`grep`/`find`/`ls` declared, so the review cannot write and never sees this session's reasoning. The spec is the requester's words — `--for`, then the active loop's contract with its claims stripped, then the session's user messages minus acknowledgements, capped at 8 KB — and the reviewer answers requirement conformance before findings. Findings arrive as one message with a provenance line naming the spec, baseline, and reviewed revision; a diff over 64 KB is written to a temp patch the reviewer pages through `read`, so a review never writes into the repository — the inline cap is set by the OS argument limit rather than taste, because the whole prompt travels as one argv entry. Findings are the last assistant message on the reviewer's event stream, so a length stop, a non-zero exit, or a reviewer that stops itself (a signal to the process group) marks them partial instead of complete; progress is a foreground modal (last tool, tool count, tokens, elapsed, repainted on its own clock so a stalled reviewer still moves) — Esc or Ctrl+C cancels the review from there without injecting a partial list, the only place cancellation is reachable because the agent is idle during a review, a 20-minute timeout kills it as a backstop, and every review appends one JSONL usage record — baseline, model, thinking level, duration, tokens, outcome — to `<session dir>/review/usage.jsonl`. Findings arrive as a turn that triages them (accept, dispute, escalate) and is told not to change code until asked; `--quiet` skips the turn, and each review keeps its own session under `<session dir>/review/` so it can be re-read or resumed with `pi --session` — nothing prunes it, since Pi does not prune sessions either, and the directory is isolated for a one-line cleanup. `--model`, `--thinking`, and `--show-spec` round it out.
* The `commit` skill works in jj workspaces: it probes `jj root` before `git rev-parse`, so a colocated repository commits through `jj commit` or `jj describe` — paths for a partial commit, `jj log -r @- --no-graph -T description` to read it back — instead of staging through the index and moving HEAD behind jj's back. Style discovery is unchanged apart from the jj form of the history read, and signing is documented as push-time `signing.behavior` rather than a per-commit flag. The `tangled`, `github`, and `gitlab` skills gain the jj spelling of the push they already describe (`jj git push`, force-with-lease by default).

* Replaced the `goal` extension with `loop`: a durable request/criteria contract whose checks run in the harness, that stops at `ready_for_review` for human approval, and that mirrors its state into `.pi/loop/` while keeping session entries canonical. Old `goal` session entries are never read or migrated and stay inert; there is no `/goal` alias or `get_goal`/`create_goal`/`update_goal` compatibility layer.

* Editing a `ready_for_review` loop's contract now demotes it to `draft`: a changed criterion is unproven, and keeping the old status let `/loop approve` accept a contract whose checks never ran. The demotion re-enters the draft flow, so the model proposes criteria and the human confirms them before the loop runs again.
* `/loop` on a ready-for-review loop opens a selector for the next action — Close, resume, edit, or approve. Close is first and the terminal Approve last, so a stray Enter dismisses instead of accepting; non-interactive sessions still print the summary.
* The `notify` extension now puts useful context in the notification: the title is the session name (or the working directory's basename), and the body is a one-line snippet of the final response with Markdown stripped (the prompt it answered when the run produced no text, the provider error when one survived Pi's retries). It stays quiet for aborted runs and turns under ten seconds, and it no longer writes its OSC sequence outside TUI mode, where it corrupted `--mode json`, `--mode rpc`, and redirected `-p` output.
* Stopped publishing to npm: the tag-triggered staging workflow and the trusted-publisher release steps are gone, and `package.json` is `private`. Pi consumes the package from a local path or git source; `version` and `CHANGELOG.md` remain the update signal.
* The `tangled` skill tracks `tg` 0.10.0: `tg pr mark-merged` records a merge performed outside `tg`, listings no longer default to open tickets, `pipeline status` (not `pipeline logs`) is the pass/fail signal, and expired sessions are documented. It is rewritten from the CLI's own help and source instead of the upstream GPL-3.0 skill, so its credit sentence and `NOTICE` entry are gone.
* Removed the `lemonade-classifiers` extension (added in 0.3.0); codemode's classifiers come from built-in providers again.
* Moved the `plan-audit` skill out of the package; it now lives in the dotfiles repo as a project-local skill.
* Added the `checkpoint` extension: snapshots the working copy at the start of each prompt's first turn and restores file contents when navigating via `/tree`. Snapshots persist as `checkpoint` session entries (keyed to the user entry that started the turn), are labeled `jj:<change-short>` for navigation, and are restored with `jj restore --from <commit_id>`; restores are file-only, recorded as `checkpoint-restore` session entries, and the navigation is cancelled if a restore fails.
* `kagi`'s `extract.mjs --out` writes the document only to the file, rejects flag-shaped paths, and reports write failures without a stack trace. The `gitlab` skill requests review with `--reviewer` (not `-r`, which only marks the MR ready), and the `commit` skill requires `git rev-parse --is-inside-work-tree` to print `true` rather than merely exit 0.

## 0.4.0

* Removed the `review-loop` extension (added in 0.2.0) and the `report_review_findings` tool it registered. Review state surfaced in sessions with no round running, and agents reached for the findings tool when nothing was reviewing them.
* The release workflow no longer calls `npm stage list`, which OIDC trust tokens are not allowed to run and which failed behind a swallowed `E401`. An already-published version is still skipped from the anonymous packument read, that read now aborts instead of reading any failure as "unpublished", and an already-staged version is recognised from the registry's duplicate-version rejection.

## 0.3.0

* Added the `lemonade-classifiers` extension, which registers the System One decision models a Lemonade server answers on `/v1/systemone` as codemode classifiers. Models are discovered from `GET <baseUrl>/models` by their `systemone` label, classification is delegated to Pi's built-in `typesafe-system-one` transport, and an unreachable or model-less server registers nothing rather than failing at startup. Configure with `LEMONADE_BASE_URL` and `LEMONADE_API_KEY`.

## 0.2.0

* Added the `review-loop` extension: `/review-loop` runs a review-feedback loop over the changes since a baseline, hands actionable findings to the coding agent, and re-reviews the delta until the readiness gate holds, a decision is owed, or the round budget is spent. Reviewers report findings through a tool call, so findings carry ids across rounds; `--model` and `--thinking` review under a different model that is restored when the round ends; project guidance is read from the nearest `REVIEW.md`.
* The `plan-audit` skill refreshes its shipped Go-tier limits, new plans and promos, free SKUs, and intelligence snapshot, and now reports usage it cannot price and pools it divides by an assumed limit instead of folding both into a $0.00 row. Reference data carries a `refresh` block so staleness is visible.
* The `tangled` skill tracks `tg` 0.9.0: a pull request round names a published commit range rather than a patch of local commits, merges rebase those commits and complete the ticket, and the skill documents issue and PR labels, `--expected-cid`, pipeline approve/retry/cancel/trigger, pending attestations, and `--foster-knot`.

## 0.1.1

* Releases are staged for approval with provenance instead of published directly. Package contents are unchanged from 0.1.0.

## 0.1.0

* Added the `goal` extension for long-running objective mode with automatic continuation.
* Added the `notify` extension for OSC 777 terminal notifications when Pi is waiting for input.
* Added the `plan` prompt for lightweight discussion and planning before doing work.
* Added the `commit`, `github`, `gitlab`, `kagi`, `plan-audit`, and `tangled` skills.
