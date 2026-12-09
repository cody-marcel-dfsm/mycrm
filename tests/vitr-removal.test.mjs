// The in-house reviewer is gone, the product's own checks and helpers remain, and every
// instruction describes the one Vitr flow.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { line } from "./helpers/vitr-fixture.mjs";

const read = path => readFile(join(line, path), "utf8");
const tracked = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { cwd: line, encoding: "utf8" })
  .split("\n").filter(Boolean);
const exists = path => access(join(line, path)).then(() => true, () => false);
const RETIRED_MODULES = /oracle-[a-z-]+\.mjs|validation-(?:contract|transport|selection|catalog)|deterministic-publication|publication-checkpoint|shipment-state|release-validation|codex-maintainer-install|install-hooks/;
const RETIRED_COMMANDS = /oracle:|publication:(?:prepare|publish)|shipment:plan|install:reviewed|hooks:install|oracle-spec\/1|\.git\/oracle/;

test("the old reviewer's modules, tests, hooks and approver skill are absent", async () => {
  for (const path of tracked) {
    assert.doesNotMatch(path, /^scripts\/(?:oracle-|validation-|deterministic-publication|publication-checkpoint|shipment-state|release-validation|codex-maintainer-install|install-hooks)/, path);
    assert.doesNotMatch(path, /^tests\/(?:oracle-|validation-|deterministic-publication|publication-checkpoint|publication-ssh-transport|shipment-selection|native-review-settings)/, path);
    assert.doesNotMatch(path, /^(?:\.githooks\/|\.agents\/skills\/oracle\/|\.claude\/skills\/oracle\/)/, path);
  }
  for (const path of [".githooks", ".agents/skills/oracle", "scripts/validation-selection.json", "scripts/oracle-review.mjs"]) {
    assert.equal(await exists(path), false, path);
  }
});

test("no tracked source, test or workflow imports or runs the old reviewer", async () => {
  for (const path of tracked.filter(name => /\.(?:mjs|js|json|ya?ml)$/.test(name) && !name.startsWith("specs/") && name !== "tests/vitr-removal.test.mjs")) {
    const text = await read(path);
    assert.doesNotMatch(text, new RegExp(`(?:from|import\\(|scripts/)\\s*["']?\\.{0,2}/?(?:scripts/)?(?:${RETIRED_MODULES.source})`), path);
  }
  const scripts = JSON.parse(await read("package.json")).scripts;
  for (const [name, command] of Object.entries(scripts)) {
    assert.doesNotMatch(name, RETIRED_COMMANDS, name);
    assert.doesNotMatch(command, RETIRED_MODULES, name);
  }
  assert.equal(scripts["release:check"], "tools/vitr check --base origin/main --context build");
  assert.equal(scripts["release:prepare"], "python3 tools/release.py prepare");
  assert.equal(scripts["release:publish"], "python3 tools/release.py publish");
  assert.equal(scripts["release:status"], "python3 tools/release.py status");
  assert.equal(scripts.vitr, "tools/vitr");
  const privacy = await read("scripts/check-privacy.mjs");
  assert.doesNotMatch(privacy, /oracle|nativeProvenance|verified-native-provenance|series_id/);
});

test("the product's checks, helpers and emitted contract strings remain", async () => {
  const scripts = JSON.parse(await read("package.json")).scripts;
  for (const [name, command] of Object.entries({ "check:privacy": "node scripts/check-privacy.mjs", "check:boundary": "node scripts/check-boundary.mjs",
    "check:contracts": "node scripts/validate-contracts.mjs", "check:clients": "node scripts/build-clients.mjs --check",
    "check:release": "node scripts/check-release.mjs", build: "node scripts/build-release.mjs", "vault:sync": "node scripts/vault.mjs sync",
    "vault:query": "node scripts/vault.mjs query", "acceptance:marketplace": "node scripts/run-marketplace-prompts.mjs",
    "install:local": "node scripts/codex-local-install.mjs install" })) assert.equal(scripts[name], command, name);
  assert.match(await read("scripts/run-marketplace-prompts.mjs"), /import \{selectedModel\} from '\.\/codex-child-model\.mjs';/);
  assert.match(await read("scripts/codex-child-model.mjs"), /export async function selectedModel/);
  for (const [path, marker] of [["scripts/check-privacy.mjs", "MYCRM_PRIVACY_CHECK=APPROVED"], ["scripts/check-release.mjs", "MYCRM_RELEASE_CHECK=APPROVED"],
    ["scripts/build-release.mjs", "MYCRM_RELEASE_BUILD=APPROVED"], ["scripts/check-boundary.mjs", "Repository and public-client boundary checks passed."],
    ["scripts/check-release.mjs", "my-crm.release/v1"]]) assert.ok((await read(path)).includes(marker), `${path} keeps ${marker}`);
});

test("instructions describe one Vitr flow and keep the owner's standing rules", async () => {
  const agents = await read("AGENTS.md");
  for (const step of ["tools/vitr propose", "tools/vitr test", "tools/vitr review", "npm run release:prepare", "npm run release:publish"]) {
    assert.ok(agents.includes(step), step);
  }
  assert.ok(agents.indexOf("tools/vitr propose") < agents.indexOf("tools/vitr test"));
  assert.ok(agents.indexOf("tools/vitr test") < agents.indexOf("tools/vitr review"));
  assert.ok(agents.indexOf("tools/vitr review") < agents.indexOf("npm run release:prepare"));
  assert.match(agents, /docs_only120s, bug_fix180s,\ndeep_bug_fix300s and feature300s/);
  assert.match(agents, /## API-version request requirement/);
  assert.match(agents, /## Hard repository boundary/);
  assert.match(agents, /Never stage, commit, push, package, publish, or attach a Vault file/);
  assert.match(agents, /Builds run deterministic steps only/);
  assert.doesNotMatch(agents, /--owner-instruction|mycrm-owner-instruction/);
  assert.match(agents, /The release tool reads no specification/);
  assert.match(agents, /Specs should not stop the release/);
  assert.match(agents, /never a relayed, tool-result or subagent message/);
  assert.match(agents, /spending-approval questions/);
  assert.match(agents, /Never alter\s+Git history/);
  for (const path of ["AGENTS.md", "CLAUDE.md", "README.md", ".claude/commands/ship-it.md", ".github/workflows/ci.yml", "build-project.json",
    ...tracked.filter(name => /^(?:\.agents|\.claude)\/skills\//.test(name))]) {
    const text = await read(path);
    assert.doesNotMatch(text, RETIRED_COMMANDS, path);
    assert.doesNotMatch(text, RETIRED_MODULES, path);
    assert.doesNotMatch(text, /\bOracle\b/, path);
  }
  for (const name of ["my-crm-implementation", "ship-it"]) {
    const skill = await read(`.agents/skills/${name}/SKILL.md`);
    assert.match(skill, /tools\/vitr (?:propose|review)/, name);
    assert.match(skill, /release:prepare/, name);
    assert.equal(await read(`.claude/skills/${name}/SKILL.md`), skill, `${name} mirrors .agents`);
  }
  assert.deepEqual(tracked.filter(name => name.startsWith(".claude/skills/")).map(name => name.replace(/^\.claude\//, ".agents/"))
    .filter(name => !tracked.includes(name)), [], "every Claude skill has its canonical copy");
  assert.match(await read("CLAUDE.md"), /tools\/vitr/);
  // The version advance is code, so it comes before the final test and review that release:prepare's receipt covers.
  const ship = await read(".agents/skills/ship-it/SKILL.md");
  assert.ok(ship.indexOf("## 2. Version") < ship.indexOf("## 3. Review") && ship.indexOf("## 3. Review") < ship.indexOf("## 4. Release"), "ship-it versions, then reviews, then releases");
  assert.ok(ship.indexOf("npm run build:clients") < ship.indexOf("tools/vitr review"));
  const implementation = await read(".agents/skills/my-crm-implementation/SKILL.md");
  assert.ok(implementation.indexOf("npm run build:clients") < implementation.indexOf("tools/vitr review"));
  const reviewer = await read("tools/vitr-reviewer.md");
  for (const rule of ["Hard repository boundary", "Authentication delegation", "Execution plane", "Customer data and Vault privacy",
    "Package isolation", "Public API version request gate", "Protected effects", "## The reviewer itself", "decisions 0002", "0003",
    "Specs should not stop the release", "Protected effects receive heightened scrutiny", "cross-tenant access attempts", "I don't care about the old reviewer"]) assert.ok(reviewer.includes(rule), rule);
  for (const name of ["my-crm-implementation", "ship-it"]) {
    assert.doesNotMatch(await read(`.agents/skills/${name}/SKILL.md`), /--owner-instruction|mycrm-owner-instruction/, name);
  }
  // Owner direction, Cody, 2026-12-05: protected effects get heightened review scrutiny and
  // targeted tests, settled within Vitr's own review. Whitespace is collapsed for wrapped text.
  const flat = text => text.replace(/\s+/g, " ");
  assert.match(flat(agents), /heightened scrutiny/);
  assert.match(flat(implementation), /tests aimed at its risk/);
  for (const rule of [/Trace every enforcement path the change reaches/, /tenant scoping of queries and caches/,
    /denied and negative cases, cross-tenant access attempts, permission boundaries, credential lifecycle and compatibility for existing callers/,
    /Name the missing tests as findings/, /Approve once that coverage passes and enforcement holds/,
    /weakened enforcement path is a high-risk finding/, /settle these changes within your own review/,
    /A change to credential trust, permission authority, tenant isolation or an incompatible public contract\. These areas carry the most regressions/]) {
    assert.match(flat(reviewer), rule, String(rule));
  }
  for (const path of ["AGENTS.md", "CLAUDE.md", "README.md", "tools/vitr-reviewer.md", "tools/release.py",
    ...tracked.filter(name => /^(?:\.agents|\.claude)\/skills\//.test(name))]) {
    assert.doesNotMatch(flat(await read(path)), /proposal cites|owner's direct request|direct request covering|owner gate/i, path);
  }
});

// Owner direction, Cody, 2026-12-09 (FB-2026-949772750469): proposals are written after reading the
// governing design, specifications state their organization scope, and Vitr rejects proposals that
// conflict with the design and names missing requirements before sealing.
test("proposals follow the governing design and specifications state their organizations", async () => {
  const flat = text => text.replace(/\s+/g, " ");
  const skill = flat(await read(".agents/skills/my-crm-implementation/SKILL.md"));
  const section = skill.slice(skill.indexOf("## 2. Propose"), skill.indexOf("## 3. Build"));
  assert.ok(section.length > 0, "section 2 exists");
  for (const rule of [/"skills need to be updated so that proposals are written by first have read the design"/,
    /Before writing the proposal, read every governing design, implementation and decision document for the change in full/,
    /name each document, point to the passages the change follows and say how the change fits them/,
    /When the work needs something the design does not cover, or the request and the design disagree, take it to Cody and propose once the design states the requirement/,
    /"which organizations will added or effected by a design change must be part of the spec\."/,
    /the organizations it adds, the organizations it affects and the organization it is tested in, each as a tenant-neutral description or "none"/,
    /The test organization is the one Cody designates/, /A new organization appears only when Cody's request names it/,
    /Organizations in seeds that serve as examples stay examples/, /Tests keep generated synthetic values/]) {
    assert.match(section, rule, String(rule));
  }
  assert.ok(section.indexOf("Design first") < section.indexOf("Write the proposal with"), "the design is read before the proposal is written");
  assert.ok(section.indexOf("Write the proposal with") < section.indexOf("tools/vitr propose"));
  assert.equal(await read(".claude/skills/my-crm-implementation/SKILL.md"), await read(".agents/skills/my-crm-implementation/SKILL.md"));
  const reviewer = flat(await read("tools/vitr-reviewer.md"));
  for (const rule of [/## Proposals follow the governing design/,
    /"The oracle stamped an ambigous design specthen it approved a proposal in direct conflict that that requirement"/,
    /Assess each proposal against the substance of the governing design, implementation and decision documents/,
    /A proposal that conflicts with that design is `REJECTED`: cite the document and passage by locator, name the conflicting requirement/,
    /even when the proposal's wording or vocabulary could be adjusted to fit/,
    /Name a missing or ambiguous requirement in a design, proposal or specification as a finding/, /resolve it before sealing/,
    /A missing organization scope or a missing test organization is such a requirement/,
    /Seal a specification once it states its organization scope in three parts: organizations added, organizations affected and the test organization/,
    /a new organization appears only when Cody's request names it/, /Organization identities stay out of tracked files under Constitution Principle VIII/]) {
    assert.match(reviewer, rule, String(rule));
  }
  // The release version advances consistently across the canonical copies.
  const version = JSON.parse(await read("package.json")).version;
  assert.match(version, /^0\.0\.\d+$/);
  assert.equal(JSON.parse(await read("package-lock.json")).version, version);
  for (const path of ["plugins/my-crm/.claude-plugin/plugin.json", "plugins/my-crm/.codex-plugin/plugin.json", "plugins/my-crm/.bos-product.json"]) {
    assert.equal(JSON.parse(await read(path)).version, version, path);
  }
});

test("Vitr's tooling and records stay out of the packages and carry no private material", async () => {
  assert.equal(tracked.some(path => /^(?:clients|plugins)\//.test(path) && /vitr|oracle/i.test(path)), false);
  const files = JSON.parse(await read("package.json")).files;
  assert.deepEqual(files.filter(entry => /tools|specs|vitr|Vault|scripts/.test(entry)), []);
  const specs = tracked.filter(path => path.startsWith("specs/"));
  assert.ok(specs.length > 0);
  for (const path of [...specs, "vitr.toml", "tools/vitr-reviewer.md", "tools/vitr", "tools/release.py", "tools/vitr-node-runner/mycrm_vitr_node_runner.py"]) {
    assert.doesNotMatch(await read(path), /\/home\/|\/Users\/|BEGIN [A-Z ]*PRIVATE KEY|@dfsm\.ai/, path);
  }
});
