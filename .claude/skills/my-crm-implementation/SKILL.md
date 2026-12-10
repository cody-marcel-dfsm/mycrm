---
name: my-crm-implementation
description: Implement a My CRM change on canonical main through sync-in, a Vitr proposal that writes a sealed specification, implementation within its scope, the specification's tests, Vitr's completed review and shipment to the build, which releases it.
---

# My CRM implementation

Use this skill for every My CRM change. Follow `AGENTS.md` and the private
`Vault/docs/CONSTITUTION.md`. Ordinary implementers run the `tools/vitr` commands and
consume their results; the reviewer runs in its own process under
`tools/vitr-reviewer.md`. Work only in the canonical checkout on `main`; create no
worktree and no branch other than the version-named release ref the release tool
pushes.

## 1. Sync in and record the base

```sh
git status --porcelain=v1 --untracked-files=all   # commit the work it lists first
git fetch --all --tags &&
test "$(git rev-list origin/main..main)" = "$(git rev-list main --not --remotes --tags)" &&
git rebase origin/main &&                          # replay unpublished commits in order
git rev-parse origin/main &&                       # record as the base
git merge-base --is-ancestor origin/main HEAD      # must succeed
```

Canonical `main` is the fetched `origin/main` plus a straight line of this checkout's
unpublished commits, and the sync keeps it that way. `git fetch --all --tags` refreshes
every remote-tracking ref and tag; a commit reachable from any of them is protected.
The `test` line confirms that every commit in `origin/main..main` is unprotected; the
fetch, the `test`, the replay, the base record and the ancestry check form one `&&` chain, so
each runs only after the one before it succeeds and the first failure is the sync's
exit status, and `git rebase origin/main` then replays exactly those commits, in their existing order,
onto the fetched `origin/main`; the sync creates no merge commit. Resolve a conflict
inside the replayed commit, preserving both sides' behavior, continue the replay, and
rerun the affected tests. When the fetch fails, the sync stops there. When the `test` line fails, a commit to replay is already
protected (for example a pushed `release/<version>` ref whose fast-forward of `main`
did not happen because remote `main` advanced): the sync stops before the replay with
history as it is, and you report that divergence as the concrete blocker on your
feedback item. Keep every working file
(request, proposal, notes, outputs) under the Git-ignored `Vault/tmp/<workflow>/`,
never in system temporary storage. `check:privacy` scans that directory, so delete
saved logs that contain run identifiers.

## 2. Propose and obtain the sealed specification

Read the original request (feedback item), its design, the task and the code. Write
the proposal with **Problem**, **Cause** and **Recommended change** (at most three
concise sentences each), naming the planned scope paths, change class and tests. A
`feature` names its design and the test plan bound to it.

### API and MCP discovery first (owner direction, Cody, 2026-12-10)

Every design starts from its API. State each capability as a discovered operation
first: its name, input and output schema, and the authority that admits it, published
through MCP discovery so the identity and every client reach it there. UIs feed off that
API: a UI is designed after the operations it renders and calls the same operations any
client calls. A proposal lists its discovered operations before any UI it adds or
changes.

```sh
tools/vitr propose Vault/tmp/<workflow>/proposal.md
```

`REJECTED` returns every finding at once: repair the proposal as one set and propose
again. `APPROVED` writes the sealed specification to `specs/`: scope, acceptance
criteria, the tests that prove them, the change class and the classifications. Never
edit or reseal it; a change of scope, class or tests gets a revised specification
through `tools/vitr propose --revise <spec> <file>`. Genuine documentation-only
changes, which change no `[code]` path in `vitr.toml`, need no specification. Use
`tools/vitr ask "<question>"` for architecture questions.

## 3. Build and commit

Implement exactly the specification's scope. A change that will be released also
advances the release version with `npm run release:version`, which moves only the last
0.0.x component past published main's, writes `package.json`, `package-lock.json` and
the canonical plugin manifests and regenerates the clients, before the final test and
review: version metadata is code. Commit each unit of work with the specification, ending the message with the
agent's `Co-Authored-By:` trailer. Protected commits stay exactly as published, and the
sync's guarded `git rebase origin/main` is the one replay of unpublished commits; every
other change to recorded work, repairs included, is a new commit.

## 4. Pass the tests

```sh
npm test
tools/vitr test specs/<spec>.json
```

`npm test` runs the privacy, boundary, contract and client parity checks and the
product suite. `tools/vitr test` runs exactly the specification's tests on the
committed code through the `node-complete` runner: a test passes only when it ran at
least one test and every test passed. A bug fix shows its focused test failing before
the fix and passing after.

Fix everything you find broken while you validate and test, whoever last touched it
(owner direction, Cody, 2026-12-09: "who touchs a file is irrlevent. If you discover
something broken it should be fixed."). A failing test, check or file earns its repair
in the same flow, with the specification that covers it.

## 5. Review

```sh
tools/vitr review specs/<spec>.json
```

Repair every finding, commit, test and review again until `APPROVED` with no open
high-risk findings. An approved review writes a receipt bound to the candidate's code.

## 6. Re-sync and ship

```sh
git fetch --all --tags
git merge-base --is-ancestor origin/main HEAD
npm run ship
```

When `origin/main` moved, sync again through step 1's guarded `git rebase origin/main`.
The replayed HEAD is a new candidate: it reruns its specification's tests and its own
`tools/vitr review` before shipping. Earlier receipts stay as written and cover only the
code they bound; any commit that changes code after an approval needs its own
test and review, since the receipt binds the candidate's code. `npm run ship` submits
canonical main's committed HEAD to My CRM's build and waits for it: the build runs
every category, then `release:prepare` (the receipt, product checks and the exact
`release/<version>` branch) and `release:publish` (that branch's `ci.yml` run, then a
leased fast-forward of main) on its code line, and only `SUCCESS` exits zero. The
receipt stays in this checkout's `.vitr/receipts/`; it is not uploaded. After an
observation timeout or a lost response, run `npm run ship -- --resume <ticket>` with
the ticket path it printed; it never submits the same change twice. If a step needs
something you cannot do, stop at the last verified step and state exactly what is
needed.
