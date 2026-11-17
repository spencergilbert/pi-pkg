---
name: tangled
description: Interact with Tangled through the `tg` CLI — repositories, issues, pull requests and their labels, CI pipelines, SSH keys, and strings. Use for any tangled.org task; `tg` is authenticated, resolves the repository from `origin` or an explicit handle/repo, and returns structured JSON.
compatibility: Requires the `tg` CLI installed and logged in (`tg auth status`). Setup is documented in README.md in this directory; the surface below is `tg` 0.9.0.
---

# Tangled

Use `tg` for Tangled work, not `curl` against `api.tangled.org`. It holds your atproto session, resolves the repository from the checkout or an explicit `handle/repo`, and renders its own output.

```bash
tg repo ...  tg issue ...  tg pr ...  tg pipeline ...  tg ssh-key ...  tg string ...
```

`tg <command> --help` is the source of truth for flags, and the Nix package also installs per-command man pages (`man tg-pr-create`). Read them instead of guessing, and re-read them after an update: `tg` has moved fast — PRs stopped being local patches in 0.8.0, and labels and `--expected-cid` arrived in 0.9.0.

Tangled is not GitHub on another domain: a repository belongs to an atproto account whose handle is a domain (`alice.example.com`), lives on a host called a *knot*, and is addressed as `handle/repo`. Issues and PRs are records keyed by an `at://` record key — a TID like `3myiljypb3k22`, or a short number like `12` on repositories imported from elsewhere. Both are only keys; nothing routes by number.

## Habits that matter

- **Let `tg` infer the repository, and name it when the target is not `origin`.** Commands read every remote with `origin` first, accept both `handle/repo` and repository-DID (`git@tangled.org:did:plc:...`) URLs, and verify a custom knot host against the repository record. So a checkout usually needs no repository argument. Pass one anyway when `origin` is a fork, when there is no Tangled remote, or when several remotes compete: `[handle/repo]` positionally on listing commands, `-R/--repo handle/repo` on record and CI commands.
- **Address issues and PRs by record key.** The key is the last segment of the `at://` URI (`.../org.tangled.track.ticket/3myiljypb3k22`) and the `RKEY` column of `tg pr list`. There is no `#123` and no `tg issue 123`.
- **Project the output.** `--json` wraps most lists in `{"items": [...]}` — the exception is `tg pipeline list`, which prints a bare array — and a single record is the domain object (`rkey`, `title`, `state`, `body`, `cid`, `author.handle`, `sourceBranch`, `targetBranch`, `labels`, `commentCount`, `updatedAt`). Bound listings with `--limit` (positive), filter with `--state` (issues `open|closed|completed`, PRs `open|closed|merged`), `--author`, and `--label` (repeatable; every one must match), and order with `--order asc|desc`. Listings default to open records.
- **Hold the `cid` while you decide.** `view --json` includes the record CID, and every write is conditional on the CID it reads just before writing. Passing the CID you read as `--expected-cid` to `issue|pr edit`, `issue|pr close`, or `pr reopen` also fails when the record moved in the meantime, instead of silently overwriting a decision someone made after you read it.
- **Never let `tg` open an editor.** Without `--body`/`--body-file` — or without a title, for `issue create` and `pr create` — it launches `$EDITOR` and waits, which in an agent session means a hidden editor or a hung command. Always pass the text.
- **`--body-file` takes a path, not stdin.** `--body-file -` reads a file literally named `-`, and `-b`/`-F` are mutually exclusive. Only `tg string create` treats `-` as standard input.
- **Use a full handle.** Bare names fail (`handle syntax didn't validate via regex`): handles are domains, so `tg repo list alice` errors where `tg repo list alice.example.com` works.
- **Confirm before writing.** Issue and PR creation, comments, edits, closes, merges, pipeline approvals, retries, triggers, `repo create --push`, `repo delete --yes`, and SSH-key changes publish or destroy under the user's account; state the exact target and get a yes first, especially on repositories the user does not own.

## Auth

```bash
tg auth status --json       # {"authenticated":true,"status":"active","handle":...}
tg auth list                # every stored account and how it logged in
tg auth switch <handle>     # change the default
tg auth login <handle>      # OAuth in a browser, or an app password for headless use
tg auth attestations list   # claims saved locally when a knot write went unconfirmed
tg auth attestations retry  # publish them once the session or network recovers
```

Pass `--account <handle-or-did>` (or `TG_ACCOUNT`) to use a non-default account for one command without switching the default. Never print `tg auth token`. HTTPS pushes use `tg auth git-credential` as a Git credential helper, which mints a short-lived knot token and stores nothing.

A write is two-phase: the knot accepts the record, then `tg` attests it to the account's repo. When attestation fails the change is still live and appears under `tg auth attestations list` — retry it there instead of repeating the write, which would create a second record.

## Issues

```bash
tg issue list spencergilbert.dev/website --state open --json
tg issue view <key> -R spencergilbert.dev/website --json
tg issue create 'Title' --body-file /tmp/issue.md -R handle/repo
tg issue comment <key> --body 'Reproduced on Linux.' -R handle/repo
tg issue edit <key> --title '...' --body '...' --add-label bug -R handle/repo
tg issue close <key> --expected-cid <cid> -R handle/repo
tg issue reopen <key> -R handle/repo
```

`create` takes the title as a positional argument and refuses a body without one; comments, edits, closes, and reopens take the key first. All of them take `-R`, but the record lives in the author's repo, so only the account that opened the issue can change it — log in as that account rather than retrying.

## Labels

Labels are repository-wide definitions, shared by issues and PRs, and applied by exact name.

```bash
tg repo view handle/repo --json                       # the definitions are in labels[]
tg issue edit <key> --add-label documentation -R handle/repo
tg pr list handle/repo --label documentation --label duplicate   # both required
```

- A name must match exactly one definition: `unknown label "bug"` means no definition exists, and duplicate definitions make the edit ambiguous.
- `tg` cannot create or delete definitions — that is the web UI — so applying an undeclared label always fails. `tg repo edit --add-label` is not this: it writes repository topics.
- Deleting a definition leaves the applied references dangling; `tg` warns when it renders them.

## Pull requests submit published commits

`tg pr create` records a patch round for a **published commit range**. The source branch has to be pushed to its Tangled repository and visible in the Git mirror, with its tip equal to your local head; `tg` never pushes for you. Everything else about PRs follows from that: what lands on merge is those commits, and a round is only a frozen pointer to two commit OIDs.

```bash
git switch -c fix-clone-failure
git commit -am "Fix clone failure"
git push -u origin fix-clone-failure                    # wait for the mirror, then:
tg pr create -t 'Fix clone failure' -F /tmp/pr.md       # title always; body flag is one of -b/-F
```

- **The base is a branch name, resolved to its published tip**, defaulting to `origin`'s default branch. Fetch before creating, or `tg` errors that the local base cannot provide the published commit. Fork PRs need `-R <target>`, `--source-repo <fork>`, and an explicit `-B upstream/main`; there is no default across repositories.
- **`-H/--head` selects the source branch**; the default is the one checked out.
- **Rounds replace force pushing.** `tg pr update <key>` appends a new immutable round from the PR's recorded source branch, read at its published tip, so push the new commits and leave the branch pointing at them. Rewriting history is allowed as long as the branch ends up published at the new tip, but review written against an earlier round stops lining up — once someone has read the PR, add commits instead of amending.
- **Read before touching.** `tg pr view <key> -R ... --json` gives state, body, CID, labels, and the branch pair; `tg pr diff <key> -R ...` prints the latest round as a Unix patch. Neither shows comments: `tg` exposes `commentCount` in listings and no way to list comments, reviews, or approvals. Read the discussion with `tg browse handle/repo` and answer with `tg pr comment <key> -b '...' -R ...`.
- **Check out a round from the target's checkout:** `tg pr checkout <key> -R ...` applies the latest patch onto `pr-<key>` (`-b <name>` to rename, `-f` to reset an existing branch). It refuses when the current repository is not the PR's target.
- **Merge with `tg pr merge <key> -R ...`.** The knot rebases the latest round's commits onto the target branch, so the source commit messages are what land — not the PR title — and then the ticket is marked `completed`. There is no squash, no merge-commit choice, and no undo; `tg` warns if the code merged but the ticket state did not.
- **`completed` is terminal.** A merged PR cannot be closed, reopened, or merged again, and `pr close` refuses it.

## Presenting issues and PRs before submitting

`tg issue create` and `tg pr create` publish under the user's name the moment they run, so neither is part of "just do it" — they follow the same approval as a merge.

1. **Draft it, show it, wait.** Present the payload formatted for reading: the title on its own line, the body as rendered markdown (a fenced block only if the body itself contains fences), then one line each for the target repository and, for a PR, the `source → target` branches and how far the source is ahead. Stop there; run the create command only after an explicit yes, applying edits first.
2. **Write the body to a temp file** and pass `--body-file`, which keeps fences, backticks, and long text out of the shell quoting.
3. **Know what Tangled does not have.** No assignees, no milestones, no review requests, no draft flag, no approvals. Labels exist, but only from the repository's own definitions, and `tg` cannot create them. Rendering a GitHub-shaped template into a Tangled issue is worse than a plain title and body.

## CI

Tangled runs CI from `.tangled/workflows/*.yml` on a *spindle*; a pipeline is one commit's set of workflow runs.

```bash
tg repo view handle/repo --json          # repo record folded with the latest pipeline
tg pipeline list handle/repo             # ID, commit, trigger, status per pipeline (JSON is a bare array)
tg pipeline status handle/repo --json    # latest default-branch pipeline, with workflows[]
tg pipeline view <id> -R handle/repo     # one pipeline; the failure error per workflow
tg pipeline logs [<id>] -R handle/repo -w build.yml   # omit the ID for the latest pipeline
tg pipeline trigger <revision> -R handle/repo -w build.yml
tg pipeline retry <id> -R handle/repo
tg pipeline cancel <id> -R handle/repo
tg pipeline approve <id> -R handle/repo  # release workflows a policy held back
```

- **`logs` streams until the pipeline finishes** and exits non-zero when a workflow failed — including when the connection drops mid-stream — so run it under a timeout. With `--json` it emits one event per line (`{"type":"control",...}` / `{"type":"data",...}`), not a single document. Run `view` first to learn the workflow IDs for `-w`.
- **`trigger` takes a branch or a full commit SHA** — a SHA works outside a checkout — and `retry` starts a new pipeline from the original's stored spec. `cancel` only touches workflows that are pending, running, or blocked.
- **Blocked workflows need `approve`**, which reads as a human review of what the pipeline will run; review the source before approving.
- **`trigger`, `retry`, `cancel`, and `approve` all change CI for the repository**, so they follow the same approval as a merge. `list`, `status`, `view`, and `logs` are read-only.

## Repositories and strings

```bash
tg repo list [handle]                                  # omit the handle for your own account
tg repo search '<query>' -n 20                         # public repositories across knots
tg repo view handle/repo                               # fields, labels, latest pipeline, README
tg repo create <name> --push . --description '...'     # push an existing checkout; sets its branch as default
tg repo create <name> --clone --contribution-policy anyone
tg repo clone handle/repo [directory]                  # a bare name means your own account, and needs login
tg repo clone did:plc:...                              # clone by repository DID
tg repo fork handle/repo [name] [--knot host]
tg repo edit [handle/repo] --description ... --website ... --spindle ... --contribution-policy ... --add-label <topic>
tg repo set-default-branch <branch> [handle/repo]
tg repo delete [handle/repo] --yes                     # irreversible
```

Stars appear in `repo list`, `repo search`, and `repo view --json` (`stars`, omitted at zero; the human view does not print it), but nothing in `tg` sets them.

`tg string` is Tangled's file and snippet store: `tg string create <file>` (or `-` for stdin, with `--filename` and `-d <description>`), then `tg string list`, `tg string view <key>`, `tg string delete <key>`. `tg ssh-key list|add|delete` manages the account's keys (`add` takes an optional key file and `-t <title>`), `tg browse [handle/repo]` opens any of it in the browser, and `tg completion bash|zsh|fish|powershell` prints a completion script.
