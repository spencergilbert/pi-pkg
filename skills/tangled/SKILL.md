---
name: tangled
description: Interact with Tangled through the `tg` CLI — repositories, issues, pull requests, CI pipelines, labels, SSH keys, and strings. Use for any tangled.org task; `tg` is authenticated, resolves the repository from the checkout or an explicit handle/repo, and returns structured JSON.
compatibility: Requires the `tg` CLI installed and logged in (`tg auth status`). Setup is documented in README.md in this directory; this page describes `tg` 0.10.0.
---

# Tangled

Use `tg` for Tangled work, not `curl` against `api.tangled.org`. It holds the atproto session, resolves the repository, and renders or serializes the result. `tg <command> --help` lists every flag, and the Nix package also installs per-command man pages (`man tg-pr-create`); read them after an upgrade, because the CLI moves quickly.

## The model

Tangled is a git forge built on atproto, and four things follow from that:

- **A repository belongs to an account and lives on a knot.** The handle is a domain (`alice.example.com`), never a bare name, and the repository is addressed as `handle/repo`. The knot is the host that stores it; resolve it only when you need to pin one.
- **Issues and pull requests are tickets keyed by a record key.** The key is the last segment of the `at://` URI (`.../org.tangled.track.ticket/3myiljypb3k22`), or a short number such as `4891` on imported repositories. There is no `#123`, and listing commands print the key in their `RKEY` column.
- **A pull request is a series of rounds, not a branch.** A round points at a published commit range on the source branch. Pushing commits and running `tg pr update` appends a round; merging replays that round's commits, so the branch tip never has to be force-pushed.
- **Labels are repository-wide definitions.** They are shared by issues and PRs, applied by exact name, and created only in the web UI.

## Habits that matter

- **Let `tg` infer the repository, naming it when inference is wrong.** It scans the git remotes with `origin` first, then the current branch's remote settings, and verifies a custom knot host against the repository record before trusting it. Pass `[handle/repo]` positionally where a listing or `status` command takes it, and `-R/--repo` on record and pipeline commands. Name the repository when `origin` is a fork, when the checkout has no Tangled remote, or when several remotes compete.
- **Address tickets by record key**, exactly as `list` or the `at://` URI gave it.
- **Project the output.** `--json` is a global flag. Listings wrap rows in `{"items": [...]}` except `tg pipeline list`, which prints a bare array; `view` commands print one object. Listing rows include `commentCount` and, when set, `updatedAt`; single-record views include neither. Bound with `--limit`, filter with `--state` (issues `open|closed|completed`, PRs `open|closed|merged`), `--author`, and `--label` (repeatable; every one must match), and sort with `--order asc|desc`. With no `--state`, a listing returns tickets in every state, not just open ones.
- **Pin the read you act on with `--expected-cid`.** `view --json` returns `cid`, and passing it to `issue|pr edit`, `issue|pr close`, `pr reopen`, or `pr mark-merged` makes the write fail if the record moved in between. Re-read and re-apply on that failure; never retry blind.
- **Never let `tg` open an editor.** On every create and comment command, omitting the body flags — `--title`/`-t`, `-b/--body`, `-F/--body-file` — launches `$EDITOR` and waits, which in an agent session means a hung command; `issue create` also requires its title positionally. Always pass the text.
- **`--body-file` takes a path, not stdin.** `-` is a literal filename, and `-b` with `-F` is rejected. `tg string create` is the one place where `-` means standard input.
- **Handles must be domains.** `alice` fails validation; `alice.example.com` resolves.
- **Confirm before writing.** Creating and commenting, editing, closing, merging, reopening, triggering or retrying pipelines, creating or deleting repositories, and changing SSH keys all publish or destroy state under the user's account. Show the exact target and payload and get a yes first, especially on a repository the user does not own.

## Auth

```bash
tg auth status --json        # {"authenticated":true,"status":"active"|"expired"|"unknown","handle":...}
tg auth list                 # every stored account and how it logged in
tg auth switch <handle>      # change the default account
tg auth login <handle>       # OAuth in a browser, or an app password for headless use
tg auth attestations list    # claims saved locally when a write went unconfirmed
tg auth attestations retry   # publish them once the session or network recovers
```

`--account <handle-or-did>` (or `TG_ACCOUNT`) uses a non-default account for one command without switching the default. Never print `tg auth token`. For HTTPS pushes, `tg auth git-credential` acts as a Git credential helper that mints a short-lived knot token and stores nothing.

A session can report `authenticated: true` with `status: "expired"`: reads may still work, but writes fail until `tg auth login <handle>` renews it. Writes are two-phase — the knot accepts the record, then `tg` attests it to the account's repository. A pending attestation still means the change is live and the write result carries a warning: finish it with `tg auth attestations retry` rather than repeating the write, which would create a second record.

## Issues

```bash
tg issue list handle/repo --state open --json
tg issue view <key> -R handle/repo --json
tg issue create 'Title' --body-file /tmp/issue.md -R handle/repo
tg issue comment <key> --body 'Confirmed on Linux 6.12.' -R handle/repo
tg issue edit <key> --title '...' --add-label bug -R handle/repo
tg issue close <key> --expected-cid <cid> -R handle/repo
tg issue reopen <key> -R handle/repo
```

`create` takes the title positionally and rejects a body without one. Comments, edits, state changes, and reopens take the key first. Writes are authorized against the repository, so the active session must be able to write to it — the owner, or a collaborator its contribution policy admits. Having filed a ticket does not grant edit rights.

## Labels

A label name must match exactly one repository definition, and `tg` applies it to issues and PRs alike.

```bash
tg repo view handle/repo --json                                  # definitions are in labels[]
tg issue edit <key> --add-label documentation -R handle/repo
tg pr list handle/repo --label documentation --label duplicate   # both required
```

`unknown label "bug"` means no definition exists; duplicate definitions make a name ambiguous. `tg` cannot create or delete definitions — that is the web UI — and `tg repo edit --add-label` is not this: it writes repository *topics*. Deleting a definition leaves applied references dangling, and a viewed ticket shows them with an empty name.

## Pull requests

`tg pr create` records a round for a **published commit range**: the source branch must already be pushed to its Tangled repository, with its tip equal to the local head. `tg` never pushes.

```bash
git switch -c fix-clone-failure
git commit -am "Fix clone failure"
git push -u origin fix-clone-failure                    # wait for the mirror, then:
tg pr create -t 'Fix clone failure' -F /tmp/pr.md
```

- **The base is a branch name resolved to its published tip**, defaulting to `origin`'s default branch. Fetch first, or `tg` reports that the local base cannot provide the published commit. A fork PR needs all three of `-R <target>`, `--source-repo <fork>`, and `-B <target remote branch>`.
- **`-H/--head` selects the source branch**; the default is the checked-out branch.
- **`tg pr update <key>` appends a new immutable round** from the recorded source branch at its published tip. Push the commits and leave the branch pointing at them. Rewriting history is allowed, but review written against an earlier round stops lining up — once someone has read the PR, add commits instead of amending.
- **Read before touching.** `tg pr view <key> -R ... --json` gives state, body, CID, labels, and the branch pair; `tg pr diff <key> -R ...` prints the latest round as a Unix patch. Listings show a ticket's comment count, but `tg` has no command to read comments, reviews, or approvals: open the discussion with `tg browse handle/repo` and answer with `tg pr comment <key> -b '...' -R ...`.
- **Check out a round from a checkout of the target repository:** `tg pr checkout <key> -R ...` applies the latest patch onto `pr-<key>` (`-b <name>` renames it, `-f` resets an existing branch). It refuses when the current repository is not the PR's target.
- **`tg pr merge <key> -R ...` rebases the latest round onto the target branch**, so the source commit messages are what land — not the PR title — and the ticket then becomes `completed`. There is no squash, no merge-commit option, and no undo; `tg` warns if the code merged but the ticket state did not.
- **`tg pr mark-merged <key> --expected-cid <cid>` records a merge done elsewhere** — a web merge or a direct push. It changes only the ticket status; it never touches git.
- **`completed` is terminal.** A merged PR cannot be closed, reopened, or merged again, and `pr close` refuses it. Merge only an open PR, and note that merging re-reads the latest round: if someone else may have pushed since you read, re-check `view` and `diff` immediately before merging.

## Presenting issues and PRs before submitting

`tg issue create` and `tg pr create` publish under the user's name the moment they run, so neither is part of "just do it" — they follow the same approval as a merge.

1. **Draft it, show it, wait.** Present the payload formatted for reading: the title on its own line, the body as rendered markdown (a fenced block only if the body itself contains fences), then one line each for the target repository and, for a PR, the `source → target` branches and how far the source is ahead. Stop there; run the create command only after an explicit yes, applying edits first.
2. **Write the body to a temp file** and pass `--body-file`, which keeps fences, backticks, and long text out of shell quoting.
3. **Know what Tangled does not have.** No assignees, milestones, review requests, draft flag, or approvals. Labels exist, but only from the repository's own definitions, and `tg` cannot create them. Rendering a GitHub-shaped template into a Tangled issue is worse than a plain title and body.

## CI

CI runs from `.tangled/workflows/*.yml` on a *spindle*; a pipeline is one commit's set of workflow runs.

```bash
tg repo view handle/repo --json          # repository record folded with its latest pipeline
tg pipeline list handle/repo             # every pipeline; JSON is a bare array
tg pipeline status handle/repo --json    # default branch's latest pipeline, with workflows[]
tg pipeline view <id> -R handle/repo     # one pipeline, including each workflow's error
tg pipeline logs [<id>] -R handle/repo -w build.yml
tg pipeline trigger <revision> -R handle/repo -w build.yml
tg pipeline retry <id> -R handle/repo
tg pipeline cancel <id> -R handle/repo
tg pipeline approve <id> -R handle/repo  # release workflows a policy held back
```

- **`status` is the pass/fail check:** it exits non-zero when a workflow failed and still prints the pipeline. `view` adds per-workflow detail, `logs` the output.
- **`logs` streams until the pipeline finishes**, and exits non-zero only when the stream or a write fails — not when a workflow fails. Run it under a timeout and take the outcome from `status` or `view`. With `--json` it writes one JSON object per line (`{"type":"control",...}` / `{"type":"data",...}`) rather than a single document; run `view` first to learn the workflow IDs for `-w`.
- **`trigger` takes a branch or a full commit SHA** (a SHA works outside a checkout). `retry` starts a new pipeline from the original's stored spec, and a blocked pipeline needs `approve` first. `cancel` touches only blocked, pending, and running workflows.
- **`approve` reads as a human review of what the pipeline will run**, so review the source before approving.
- **`trigger`, `retry`, `cancel`, and `approve` change CI for the repository** and follow the same approval as a merge. `list`, `status`, `view`, and `logs` are read-only.

## Repositories and strings

```bash
tg repo list [handle]                                   # omit the handle for your own account
tg repo search '<query>' -n 20                          # public repositories across knots
tg repo view handle/repo                                # fields, labels, latest pipeline, README
tg repo create <name> --push . --description '...'      # push an existing checkout; makes its branch the default
tg repo create <name> --clone --contribution-policy anyone
tg repo clone handle/repo [directory]                   # a bare name means your own account, and needs login
tg repo clone did:plc:...                               # clone by repository DID
tg repo fork handle/repo [name] [--knot host]
tg repo edit [handle/repo] --description ... --website ... --spindle ... --contribution-policy ... --add-label <topic>
tg repo set-default-branch <branch> [handle/repo]
tg repo delete [handle/repo] --yes                      # irreversible
```

`repo create` targets `knot1.tangled.sh` unless `--knot` (or the `knot` setting) names another; `--push <path>` publishes a checkout and sets its current branch as the default branch. Stars appear in `repo list`, `repo search`, and `repo view --json` (`stars`, omitted at zero), but nothing in `tg` sets them.

`tg string` is Tangled's file and snippet store: `tg string create <file>` (or `-` for stdin, with `--filename`), then `tg string list [handle]`, `tg string view <key> [handle]`, and `tg string delete <key>`. `tg ssh-key list|add|delete` manages the account's keys (`list [handle]`, `add [key-file]` defaulting to `~/.ssh/id_ed25519.pub` and `-t <title>` to label it), `tg browse [handle/repo]` opens the repository in a browser, and `tg completion bash|zsh|fish|powershell` prints a completion script.
