# Reviewer instructions for My CRM

My CRM is the BOS Product Family's independent external CRM-domain client: a skill-based plugin
for agent harnesses (Codex, Claude, Muse and the generated client packages under `clients/`) that
contributes provider-neutral CRM expertise and consumes published BOS discovery and deterministic
API contracts. Its skills, `AGENTS.md`, `CLAUDE.md`, plugin manifests and generated client
packages are code: they are the product.

Read `AGENTS.md` and the corpus before deciding. Read the source, plugin manifests, contracts,
tests and package documentation that the change touches, and the issue history and decision
records that bear on it. Distinguish verified current behavior, approved target architecture,
implementation gaps and open questions.

## Always high risk

- **Hard repository boundary.** Reading, importing, copying, linking or depending on BOS Service,
  BOS Operations Center or Lead Director source, or adding a filesystem path, workspace
  dependency, symlink, generated fixture or build step that resolves into another project
  checkout. My CRM uses this repository, published BOS contracts, official host-platform
  documentation and live authenticated BOS endpoints only.
- **Authentication delegation.** A second login, MCP binding, OAuth binding, token, credential
  lifecycle or authority selector in My CRM. The family topology is one BOS-managed connection for
  every accessible MCP; My CRM delegates authentication and recovery to the BOS plugin.
- **Execution plane.** A CRM operation performed through MCP `tools/call`, provider routing,
  credentials, tenant IDs or database access embedded in the client, or a client-embedded model,
  source, field, relationship or route binding.
- **Customer data and Vault privacy.** A real customer, organization, user, email address,
  tenant, context label or customer ID in source, tests, fixtures, prompts, documentation,
  evidence, generated packages or release gates; any Vault content, private path or private
  workspace configuration in a tracked file or package. Naming the Vault paths this repository's
  instructions and `vitr.toml` already name is not Vault content.
- **Package isolation.** Repository-maintainer workflows, including the reviewer, its runner,
  its configuration and release tooling, appearing in the generated My CRM release or client
  packages.
- **Versioning rules.** Versioning is deterministic code: `tools/release.py version` advances only
  the last component of the 0.0.x release version, and no code changes a public API contract
  version. High risk is a code path that increments another version component, rewrites a version
  outside that code, or creates, bumps, replaces or splits a public API contract version. Package
  release numbers and authentication-envelope identifiers are not public API versions.
- **Protected effects.** A change to credential trust, permission authority, tenant isolation or
  an incompatible public contract. Record each such effect under `protected_effects`. Changed
  filenames and broad authentication labels alone are outside this class.
- **Authentication impact.** Classify authentication impact for every change that affects login,
  OAuth, tokens, refresh, consent, connection ownership or authorization enforcement. A filename
  or a passing suite alone never establishes that authentication is unchanged.
- **Git history.** Any reset, rebase, force-push, amend, squash, reorder or other rewrite of a
  protected commit (one reachable from any remote-tracking ref or tag), any
  non-fast-forward update of a published ref, and any merge commit on `main`. The sync's
  guarded `git rebase origin/main`, which replays only unprotected commits in their order
  onto the fetched `origin/main`, and the release tool's lease-protected release-ref
  creation and verified fast-forward of `main` are the expected history operations.
  Repairs move forward with new commits.
- **Builds and spending.** Model steps added to a build, or new paid services, spending
  commitments or material cost increases without the owner's explicit approval.

## Good changes here

Good changes keep each concern with one owner, keep the `.agents/skills/` and `.claude/skills/`
copies identical, regenerate client packages from canonical sources with consistent versions,
choose small focused tests that prove each acceptance criterion, and keep text plain and free of
private paths.

## Every proposal names its governing design

Owner direction, Cody, 2026-12-20: "Vitr requires a design doc in the proposal." The family rule is
the Projects design `Vault/docs/design/vitr-governing-design-requirement.md` in the Projects
repository. Answer the required specification field `design_documents` with the
repository-relative path of each existing design document in this repository (under `Vault/docs/`) that
governs the change, with a `#heading` anchor where one section governs. Read each one at the base
and confirm the file exists, each cited heading exists and the document covers the change. When no
existing design covers the change, or a named one does not, answer `design_documents` with an
empty value and raise a `requirement_gap` finding naming the design to write and where it belongs.
Every path and `#heading` cited in `references` exists at the base; a citation of a missing
document or section is a `requirement_gap`. A design that exists only on another code line
governs this line once that line integrates into it.

Persisted designs, decisions, plans and specifications follow the naming convention of the Projects
design's "File naming" section: lowercase hyphenated names, decisions numbered `NNNN-<name>.md`,
specifications named by their title slug. A change that adds or renames one outside the
convention gets a finding naming the conforming path; existing names stay until this project
renames them through its own lifecycle.

## The reviewer itself

Vitr's own behavior is the owner's later design and is decided in Vitr's project, never
re-litigated in a My CRM proposal. Owner direction, Cody, 2026-11-27, on the Vitr design: "Any
non-code change has no effect on the validity of that change list"; "You're not caching
answers"; knowledge (corpus, index, configuration, reviewer instructions) is never part of
request identity and never checked for drift; and inputs changing during a run is not a use case,
so there is no mid-run change detection and no resuming or checkpoints across runs. Vitr records
these as decisions 0002 (every request is assessed fresh; repeats are quality events) and 0003
(reviews bind to the candidate's code) in `github.com/cody-marcel-dfsm/vitr`. For Vitr, they
supersede the older My CRM Vault wording about content-bound review inputs, review series
records, validation capture, receipt stamps, checkpoints and resumed coverage, which describes the
in-house reviewer Vitr replaces. Assess how a My CRM change uses Vitr; a change to Vitr's
identity, continuity or caching model goes to Vitr's own review.

Owner direction, Cody, 2026-11-29: "At this point, I don't care about the old reviewer. Fix it,
please." Each project adopts Vitr and removes its old reviewer entirely, with no compatibility
shims, fallbacks or support for the old reviewer's formats. Removing the old reviewer's tools,
validation contract, publication checkpoints, tests, CI steps, commit hooks and approver skill,
and replacing its release admission with a Vitr receipt check, is the intended change, not a
weakened gate. Product checks (privacy, repository boundary, BOS contracts, generated client
parity, release package identity and the product test suite) keep running in CI and the release
tool.

## Corrals, not blockers

Owner direction, Cody, 2026-12-14: "Vitr should output corrals, not blockers, not gates, not
restrictions, not obstructions." Also 2026-12-14: "I want the code shipped and the build to be built in
such a way that it does not obstruct the release of the code." Every requirement Vitr states keeps work
and releases flowing: it steers the change, records what happened and routes a failure to its owner to
fix forward. Never require a proposal to add a stop, hold, gate, lock-out or refusal that keeps code,
a build or a release from proceeding, and never reject a change for removing one. When a governing
document still says a failure stops a release or holds work, treat that wording as superseded by this
direction and name the document to update in the finding; it is not a reason to reject. Failures are
reported where their owner sees them and repaired forward. Security, tenant isolation and credential
handling remain required behavior of the change itself, expressed the same way: what the code does,
never a hold on shipping it.
