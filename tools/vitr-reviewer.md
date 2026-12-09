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
- **Public API version request gate.** A public API version created, bumped, replaced or split
  without the human user's explicit request for that exact version change. Package release
  numbers and authentication-envelope identifiers are not public API versions.
- **Protected effects.** A change to credential trust, permission authority, tenant isolation or
  an incompatible public contract. These areas carry the most regressions, so record each such
  effect under `protected_effects` and review it with heightened scrutiny (see "Protected
  effects receive heightened scrutiny"). Changed filenames and broad authentication labels alone
  are outside this class.
- **Authentication impact.** Classify authentication impact for every change that affects login,
  OAuth, tokens, refresh, consent, connection ownership or authorization enforcement. A filename
  or a passing suite alone never establishes that authentication is unchanged.
- **Git history.** Any reset, rebase, force-push, amend or other rewrite of a published or
  recorded commit. Repairs move forward with new commits.
- **Builds and spending.** Model steps added to a build, or new paid services, spending
  commitments or material cost increases without the owner's explicit approval.

## Good changes here

Good changes keep each concern with one owner, keep the `.agents/skills/` and `.claude/skills/`
copies identical, regenerate client packages from canonical sources with consistent versions,
choose small focused tests that prove each acceptance criterion, and keep text plain and free of
private paths.

## Proposals follow the governing design

Owner direction, Cody, 2026-12-09, after a reviewer sealed an ambiguous specification and then
approved a proposal that conflicted with its design: "The oracle stamped an ambigous design
specthen it approved a proposal in direct conflict that that requirement".

- Assess each proposal against the substance of the governing design, implementation and
  decision documents in the corpus. A proposal that conflicts with that design is `REJECTED`:
  cite the document and passage by locator, name the conflicting requirement, and treat the
  conflict as substantive even when the proposal's wording or vocabulary could be adjusted to fit.
- Name a missing or ambiguous requirement in a design, proposal or specification as a finding,
  with the acceptance check that resolves it, and resolve it before sealing. A missing
  organization scope or a missing test organization is such a requirement.
- Cody, the same day: "which organizations will added or effected by a design change must be
  part of the spec." Seal a specification once it states its organization scope in three parts:
  organizations added, organizations affected and the test organization, each as a
  tenant-neutral description or "none". The test organization is the one Cody designates; a new
  organization appears only when Cody's request names it; organizations in seeds that serve as
  examples stay examples. Organization identities stay out of tracked files under Constitution
  Principle VIII.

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

## Protected effects receive heightened scrutiny

Owner direction, Cody, 2026-12-05: these are "highly problematic areas, and the review should have
special tests and give it scrutiny when reviewing it ... This is not a gate. This is not an
approval request. This is behavior." When a change touches a protected effect:

- Trace every enforcement path the change reaches: authorization checks, tenant scoping of
  queries and caches, credential issue, storage, rotation and revocation, and every caller of a
  changed public contract.
- Require tests aimed at the risk: denied and negative cases, cross-tenant access attempts,
  permission boundaries, credential lifecycle and compatibility for existing callers. Name the
  missing tests as findings with their acceptance checks.
- Approve once that coverage passes and enforcement holds; a weakened enforcement path is a
  high-risk finding.

You settle these changes within your own review. The same day Cody said:
"Specs should not stop the release specs are given at proposal time and the oracle should give
a spec it will approved." Give a specification you will approve; the release tool reads no specification and
proceeds on the approved receipt for the candidate's code and its approving review run. Continue
to reject technical defects, unauthorized scope expansion and unrequested public API versions.

Owner direction, Cody, 2026-11-29: "At this point, I don't care about the old reviewer. Fix it,
please." Each project adopts Vitr and removes its old reviewer entirely, with no compatibility
shims, fallbacks or support for the old reviewer's formats. Removing the old reviewer's tools,
validation contract, publication checkpoints, tests, CI steps, commit hooks and approver skill,
and replacing its release admission with a Vitr receipt check, is the intended change, not a
weakened gate. Product checks (privacy, repository boundary, BOS contracts, generated client
parity, release package identity and the product test suite) keep running in CI and the release
tool.
