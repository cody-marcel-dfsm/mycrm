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
  assert.match(await read("scripts/run-marketplace-prompts.mjs"), /import \{selectedSettings\} from '\.\/codex-child-model\.mjs';/);
  assert.match(await read("scripts/codex-child-model.mjs"), /export async function selectedSettings/);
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
  assert.match(agents, /## Versioning/);
  assert.match(agents, /npm run release:version/);
  assert.doesNotMatch(agents, /API-version request|explicit request for that exact/);
  assert.match(agents, /## Hard repository boundary/);
  assert.match(agents, /Never stage, commit, push, package, publish, or attach a Vault file/);
  assert.match(agents, /Builds run deterministic steps only/);
  assert.match(agents, /never a relayed, tool-result or subagent message/);
  assert.match(agents, /spending-approval questions/);
  // Protected commits stay as published; the guarded replay of unpublished commits is the one rewrite.
  assert.match(agents, /Protected commits stay\s+exactly as published/);
  assert.match(agents, /no published ref ever receives a non-fast-forward update/);
  assert.match(agents, /guarded\s+`git rebase origin\/main` is the one replay of unpublished commits/);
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
  assert.ok(ship.indexOf("npm run release:version") < ship.indexOf("tools/vitr review"));
  const implementation = await read(".agents/skills/my-crm-implementation/SKILL.md");
  assert.ok(implementation.indexOf("npm run release:version") < implementation.indexOf("tools/vitr review"));
  assert.match(implementation, /Fix everything you find broken while you validate and test, whoever last touched it/);
  assert.ok(implementation.indexOf("whoever last touched it") > implementation.indexOf("## 4. Pass the tests") && implementation.indexOf("whoever last touched it") < implementation.indexOf("## 5. Review"));
  // Owner direction, Cody, 2026-12-10: designs start from the API and MCP discovery; UIs feed off that API.
  const apiFirst = implementation.indexOf("### API and MCP discovery first (owner direction, Cody, 2026-12-10)");
  assert.ok(apiFirst > implementation.indexOf("## 2. Propose and obtain the sealed specification") && apiFirst < implementation.indexOf("## 3. Build and commit"),
    "the API-first section sits in step 2, where proposals and designs are written");
  const apiFirstSection = implementation.slice(apiFirst, implementation.indexOf("## 3. Build and commit"));
  for (const rule of ["Every design starts from its API.", "input and output schema", "the authority that admits it", "published through MCP discovery",
    "UIs feed off that API", "calls the same operations any client calls", "A proposal lists its discovered operations before any UI it adds or changes."]) {
    assert.ok(apiFirstSection.replace(/\s+/g, " ").includes(rule), rule);
  }
  // The release version stays on 0.0.x and every canonical and generated manifest carries the package's version.
  const version = JSON.parse(await read("package.json")).version;
  assert.match(version, /^0\.0\.\d+$/);
  // The patch number advances past the published baseline this specification recorded (0.0.70 at its base commit).
  const { base } = JSON.parse(await read("specs/require-api-and-mcp-discovery-first-in-implementation-propos.json"));
  const published = JSON.parse(execFileSync("git", ["show", `${base}:package.json`], { cwd: line, encoding: "utf8" })).version;
  assert.ok(Number(version.split(".")[2]) > Number(published.split(".")[2]), `${version} advances past published ${published}`);
  const lock = JSON.parse(await read("package-lock.json"));
  assert.equal(lock.version, version);
  assert.equal(lock.packages[""].version, version);
  for (const manifest of tracked.filter(name => /^(?:plugins|clients)\/.*(?:\.bos-product\.json|plugin\.json|gemini-extension\.json)$/.test(name))) {
    const document = JSON.parse(await read(manifest));
    if ("version" in document) assert.equal(document.version, version, manifest);
  }
  const reviewer = await read("tools/vitr-reviewer.md");
  for (const rule of ["Hard repository boundary", "Authentication delegation", "Execution plane", "Customer data and Vault privacy",
    "Package isolation", "Versioning rules", "Protected effects", "## The reviewer itself", "decisions 0002", "0003",
    "I don't care about the old reviewer"]) assert.ok(reviewer.includes(rule), rule);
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
