---
name: my-crm-implementation
description: Implement a My CRM change on canonical main through sync-in, a Vitr proposal that writes a sealed specification, implementation within its scope, the specification's tests, Vitr's completed review and the release tool.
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
git status --porcelain=v1 --untracked-files=all   # preserve everything listed
git fetch origin main
git merge --ff-only origin/main || git merge --no-edit origin/main
git rev-parse origin/main                          # record as the base
git merge-base --is-ancestor origin/main HEAD      # must succeed
```

Resolve a merge semantically and commit it before continuing. Keep every working file
(request, proposal, notes, outputs) under the Git-ignored `Vault/tmp/<workflow>/`,
never in system temporary storage. `check:privacy` scans that directory, so delete
saved logs that contain run identifiers.

## 2. Propose and obtain the sealed specification

**Design first.** Owner direction, Cody, 2026-12-09: "skills need to be updated so that
proposals are written by first have read the design". Before writing the proposal, read
every governing design, implementation and decision document for the change in full and
hold it in context, then read the original request (feedback item), the task and the code.
Write the proposal from those documents: name each document, point to the passages the
change follows and say how the change fits them. When the work needs something the design
does not cover, or the request and the design disagree, take it to Cody and propose once
the design states the requirement. Routine implementation choices inside the design
proceed as usual.

**Organizations.** Cody, the same day: "which organizations will added or effected by a
design change must be part of the spec." The proposal and its specification state the
change's organization scope in three parts: the organizations it adds, the organizations
it affects and the organization it is tested in, each as a tenant-neutral description or
"none". The test organization is the one Cody designates, and its identity stays out of
tracked files under Constitution Principle VIII. A new organization appears only when
Cody's request names it. Organizations in seeds that serve as examples stay examples.
Tests keep generated synthetic values.

Write the proposal with **Problem**, **Cause** and **Recommended change** (at most three
concise sentences each), naming the governing documents, the organization scope, the
planned scope paths, change class and tests. A `feature` names its design and the test
plan bound to it.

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
advances the release version above published main's in `package.json`,
`package-lock.json` and the canonical plugin manifests, with the clients regenerated
by `npm run build:clients`, before the final test and review: version metadata is
code. Commit each unit of work with the specification, ending the message with the
agent's `Co-Authored-By:` trailer. Never amend, reset or rewrite history; repairs are
new commits.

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

## 5. Review

```sh
tools/vitr review specs/<spec>.json
```

Repair every finding, commit, test and review again until `APPROVED` with no open
high-risk findings. An approved review writes a receipt bound to the candidate's code.
Protected effects (credential trust, permission authority, tenant isolation and
incompatible public contracts) are the areas with the most regressions. Name each one
in the proposal with the tests aimed at its risk: denied and negative cases,
cross-tenant access attempts, permission boundaries, credential lifecycle and
compatibility for existing callers. Vitr reviews those changes with heightened
scrutiny. The release reads no specification.

## 6. Re-sync and release

```sh
git fetch origin main
git merge-base --is-ancestor origin/main HEAD
npm run release:prepare -- --candidate "$(git rev-parse HEAD)"
npm run release:publish -- --candidate "$(git rev-parse HEAD)"
```

When `origin/main` moved, integrate it, rerun the affected tests and review the
integrated candidate; any commit that changes code after an approval needs its own
test and review, since the receipt binds the candidate's code. `release:prepare`
checks the receipt, runs the product checks and pushes the exact candidate to
`release/<version>`; `release:publish` waits for that branch's successful `ci.yml` run
and fast-forwards main with a lease; neither step reads a specification. Publication
uses the SSH push URL and needs no `gh` login. If a step needs something you cannot
do, stop at the last verified step and state exactly what is needed.
