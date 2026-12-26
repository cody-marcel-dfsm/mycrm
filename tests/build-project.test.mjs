import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {access, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {fileURLToPath} from "node:url";
import {promisify} from "node:util";

import {workspace} from "./helpers/fake-git.mjs";
import {checkout} from "./helpers/vitr-fixture.mjs";

const root = new URL("../", import.meta.url);
const definition = JSON.parse(await readFile(new URL("build-project.json", root), "utf8"));
const scripts = JSON.parse(await readFile(new URL("package.json", root), "utf8")).scripts;
const HOST_RUNNERS = new Set(["npm_script", "node_tests", "release_check"]);
const ALLOWED = {npm_script: ["check:privacy", "check:boundary", "check:contracts", "check:clients"], release_check: ["release:check"]};

const glob = (pattern) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`);
const matches = (patterns, name) => patterns.some((pattern) => glob(pattern).test(name));

test("the definition is My CRM's own build-project/1 and names no command", () => {
  assert.equal(definition.kind, "build-project/1");
  assert.equal(definition.project, "mycrm");
  for (const [key, category] of Object.entries(definition.categories)) {
    assert.ok(HOST_RUNNERS.has(category.runner), `${key} uses a host plugin runner`);
    for (const field of ["argv", "command", "script"]) assert.equal(category[field], undefined, `${key} names no ${field}`);
    assert.equal(category.process ?? "commit", "commit", `${key} releases from the commit build`);
  }
});

test("every selected npm script is allowlisted and defined by package.json", () => {
  for (const [key, category] of Object.entries(definition.categories)) {
    if (!(category.runner in ALLOWED)) continue;
    for (const name of category.selection) {
      assert.ok(ALLOWED[category.runner].includes(name), `${key} selects allowlisted ${name}`);
      assert.equal(typeof scripts[name], "string", `package.json defines ${name}`);
    }
  }
  assert.deepEqual(definition.categories.release.selection, ["release:check"]);
  assert.equal(definition.categories.release.runner, "release_check");
  assert.equal(scripts["release:check"], "tools/vitr check --base origin/main --context build");
});

test("rules and classification name only defined categories and every class", () => {
  const known = new Set(Object.keys(definition.categories));
  for (const rule of definition.rules) for (const check of rule.checks) assert.ok(known.has(check), check);
  const rules = definition.classification;
  for (const check of [...rules.always, ...rules.non_code, rules.docs_category]) assert.ok(known.has(check), check);
  assert.deepEqual(Object.keys(rules.selection).sort(), ["bug_fix", "deep_bug_fix", "docs_only", "feature"]);
  for (const tier of Object.values(rules.selection)) for (const check of tier.add) assert.ok(known.has(check), check);
});

test("every tracked path is routed by a rule or classified non-runtime", async () => {
  const {stdout} = await promisify(execFile)("git", ["ls-files"], {cwd: root, maxBuffer: 64 * 1024 * 1024});
  const routed = definition.rules.flatMap((rule) => rule.paths);
  const unrouted = stdout.split("\n").filter(Boolean)
    .filter((name) => !matches(routed, name) && !matches(definition.classification.non_runtime, name));
  assert.deepEqual(unrouted, []);
});

// The categories the build host selects for a change class and its changed paths.
function effective(changeClass, paths) {
  const rules = definition.classification, tier = rules.selection[changeClass];
  const selected = new Set(rules.always);
  if (tier.path_rules) for (const rule of definition.rules) if (paths.some((name) => matches(rule.paths, name))) rule.checks.forEach((check) => selected.add(check));
  tier.add.forEach((check) => selected.add(check));
  if (tier.changelist) selected.add("changelist_tests");
  return selected;
}

test("the Vitr tooling and specification paths are routed to the release gate", () => {
  for (const name of ["tools/vitr", "tools/vitr.pin", "tools/vitr-reviewer.md", "tools/vitr-node-runner/pyproject.toml",
    "tools/vitr-node-runner/mycrm_vitr_node_runner.py", "tools/release.py", "vitr.toml", "specs/a-change.json"]) {
    const checks = definition.rules.filter((rule) => matches(rule.paths, name)).flatMap((rule) => rule.checks);
    assert.ok(checks.includes("release"), `${name} routes to release`);
  }
});

test("the release gate runs for every change class and product checks keep their routing", () => {
  const rules = definition.classification;
  assert.ok(rules.always.includes("sanity"));
  assert.ok(rules.always.includes("release"));
  assert.ok(rules.non_code.includes("release"));
  for (const changeClass of ["docs_only", "bug_fix", "deep_bug_fix", "feature"]) {
    const selected = effective(changeClass, ["README.md"]);
    assert.ok(selected.has("release"), `${changeClass} runs release`);
    assert.ok(selected.has("sanity"), `${changeClass} runs sanity`);
    assert.equal(selected.has("changelist_tests"), changeClass !== "docs_only", `${changeClass} changelist tests`);
  }
  for (const name of ["src/bos/action-client.mjs", "contracts/my-crm/x.json", "plugins/my-crm/skills/my-crm/SKILL.md", "clients/muse/x", "package.json", "scripts/check-privacy.mjs"]) {
    const selected = effective("bug_fix", [name]);
    for (const check of ["contracts", "clients", "release", "sanity"]) assert.ok(selected.has(check), `${name} selects ${check}`);
  }
  const changelist = Object.values(definition.categories).filter((category) => category.dynamic === "changelist");
  assert.equal(changelist.length, 1);
  assert.equal(changelist[0].runner, "node_tests");
});

// The host's arrangement on the one checkout: authored source on a read-only mount, Vault
// masked, an empty home, /tmp and environment, no network, the installed Vitr mounted
// read-only, and only the writable scratch folders given (each empty, as in a fresh CI clone).
const NESTED = "MYCRM_HOST_ARRANGEMENT", BWRAP = "/usr/bin/bwrap", OUTPUTS = [".vitr", "dist"];
const exec = promisify(execFile);
const GIT_REDIRECTS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"];
const present = (file) => access(file).then(() => true, () => false);

// Git's one read here, `check-ignore`, through a runner (args, cwd) => succeeded; tests inject a fake.
const realGit = (args, cwd) => exec("git", args, {cwd}).then(() => true, () => false);

// As the host does, a missing output folder is created first, and only outside tracked source.
async function ensureOutput(line, name, git = realGit) {
  if (await present(path.join(line, name))) return false;
  const ignored = await git(["check-ignore", "-q", "--", `${name}/`], line);
  if (!(name.startsWith(".git/") || ignored)) throw new Error(`Output folder is tracked source: ${name}`);
  await mkdir(path.join(line, name), {recursive: true});
  return true;
}

async function files(directory) {
  const names = await readdir(directory, {recursive: true}).catch(() => []), found = {};
  for (const name of names) found[name] = await readFile(path.join(directory, name), "utf8").catch(() => null);
  return Object.fromEntries(Object.entries(found).filter(([, text]) => text !== null));
}

// When the line is Vitr's candidate copy, the nested check's tests reach the installed Vitr through
// the project's one checkout (tests/helpers/vitr-fixture.mjs), which the masked home hides: show its
// tools and locked dependencies read-only at their original paths. Node resolves
// imports above the tracked-file candidate in that same checkout.
const checkoutTools = (line) => path.resolve(checkout) === path.resolve(line) ? []
  : ["tools", "node_modules"].map(name => {
    const directory = path.join(checkout, name);
    return [directory, directory];
  });

test("only a nested candidate needs the checkout tools and installed dependencies", () => {
  assert.deepEqual(checkoutTools(checkout), []);
  const candidate = path.join(checkout, ".vitr", "runs", "candidate-synthetic", "files");
  const tools = path.join(checkout, "tools"), modules = path.join(checkout, "node_modules");
  assert.deepEqual(checkoutTools(candidate), [[tools, tools], [modules, modules]]);
});

// This probe also runs in the nested gate. The host masks home, including the
// parent checkout on hosted runners. Resolve exactly the imports the client uses.
test("nested build validation can load both installed schema packages", async () => {
  const {default: Ajv} = await import("ajv/dist/2020.js");
  const {default: addFormats} = await import("ajv-formats");
  const validate = addFormats(new Ajv()).compile({type: "string", format: "date"});
  assert.equal(validate("2026-12-25"), true);
  assert.equal(validate("invalid"), false);
});

const testNames = new Set((await readdir(new URL("tests/", root)))
  .filter(name => /^[\w-]{1,80}\.test\.mjs$/u.test(name)).map(name => "tests/" + name));

// Only public repository test names and bounded counts survive the scratch cleanup.
function checkSummary(code, outputs) {
  const count = n => Number.isInteger(n) && n >= 0 && n <= 999999 ? n : "?";
  const prefix = "CRM_GATE exit=" + count(code);
  if (code === null) return prefix + " launch";
  let state = "missing";
  for (const [name, text] of Object.entries(outputs[".vitr"] ?? {})) {
    if (!name.startsWith("tests/") || !name.endsWith(".json")) continue;
    let record;
    try { record = JSON.parse(text); } catch { state = "malformed"; continue; }
    if (!Array.isArray(record?.tests) || !record.tests.length) { state = "malformed"; continue; }
    for (const run of record.tests) {
      if (run?.outcome === "passed") continue;
      const target = testNames.has(run?.target) ? run.target : "unknown";
      return prefix + " target=" + target + " tests=" + count(run?.counts?.tests) + " failed=" + count(run?.counts?.fail);
    }
    if (state === "missing") state = "passed";
  }
  return prefix + " " + state;
}

function gateJson(text, summary) {
  try { return JSON.parse(text); } catch { throw new Error(summary + " invalid JSON"); }
}

test("arrangement diagnostics bound nested results without exposing raw test output", () => {
  const summary = tests => checkSummary(1, {".vitr": {"tests/a.json": JSON.stringify({tests})}});
  assert.equal(summary([{outcome: "passed"}]), "CRM_GATE exit=1 passed");
  assert.equal(summary([{target: "tests/release-tooling.test.mjs", outcome: "failed", counts: {tests: 6, fail: 2}, output: "hidden"}]),
    "CRM_GATE exit=1 target=tests/release-tooling.test.mjs tests=6 failed=2");
  assert.equal(summary([{target: "hidden", counts: {tests: "hidden", fail: -1}}]), "CRM_GATE exit=1 target=unknown tests=? failed=?");
  assert.throws(() => gateJson("hidden", "CRM_GATE exit=2 missing"), {message: "CRM_GATE exit=2 missing invalid JSON"});
  assert.equal(checkSummary(null, {}), "CRM_GATE exit=? launch");
  assert.equal(checkSummary(2, {}), "CRM_GATE exit=2 missing");
  assert.equal(checkSummary(2, {".vitr": {"tests/b.json": "hidden"}}), "CRM_GATE exit=2 malformed");
});

// Runs argv in the arrangement with only `writable` mounted writable; returns its outputs.
async function arranged(line, writable, argv, {venv = null, extra = [], git = realGit, env = {}} = {}) {
  // Scratch output folders hold Vitr state, candidate copies and their links: they live in this
  // checkout's root .vitr/work/build-project/, which the privacy scan other test files run skips.
  const parent = path.join(fileURLToPath(root), ".vitr/work/build-project");
  await mkdir(parent, {recursive: true});
  const scratch = await mkdtemp(path.join(parent, "host-"));
  try {
    const binds = [], own = {};
    for (const name of writable) {
      await ensureOutput(line, name, git);
      own[name] = path.join(scratch, name.replace(/\//g, "_"));
      await mkdir(own[name]);
      binds.push("--bind", own[name], path.join(line, name));
    }
    // The host pins its Vitr installation read-only at .vitr/venv.
    const pinned = venv ? ["--ro-bind", venv, path.join(line, ".vitr/venv")] : [];
    for (const [source, target] of extra) pinned.push("--ro-bind", source, target);
    // Under Vitr's check the line is a plain copy whose Git commands reach the project's one
    // repository through Git's redirect variables: keep them, and what they name, read-only.
    const redirects = [];
    for (const name of GIT_REDIRECTS) {
      const value = process.env[name];
      if (!value) continue;
      redirects.push("--setenv", name, value);
      // A target holding the line (the work tree is the line or a folder around a fixture) is
      // never remounted over the line and its writable outputs, already bound.
      for (const target of value.split(":").filter(Boolean)) {
        const within = path.relative(path.resolve(target), path.resolve(line));
        if (within.startsWith("..") || path.isAbsolute(within)) pinned.push("--ro-bind", target, target);
      }
    }
    // The enrolled runtime stays visible under the masked home, as the host binds it.
    const runtime = path.dirname(path.dirname(process.execPath));
    const mask = await present(path.join(line, "Vault")) ? ["--tmpfs", path.join(line, "Vault")] : [];
    const sandbox = [
      "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", "--tmpfs", os.homedir(),
      "--ro-bind", runtime, runtime, "--ro-bind", line, line, ...mask, ...binds, ...pinned,
      "--unshare-all", "--die-with-parent", "--new-session", "--clearenv",
      "--setenv", "PATH", process.env.PATH, "--setenv", "HOME", "/tmp/home", "--setenv", NESTED, "1",
      ...redirects, ...Object.entries(env).flatMap(([name, value]) => ["--setenv", name, value]),
      "--chdir", line, "--", ...argv
    ];
    const result = await exec(BWRAP, sandbox, {maxBuffer: 64 * 1024 * 1024}).catch((error) => error);
    const outputs = Object.fromEntries(await Promise.all(Object.entries(own).map(async ([name, folder]) => [name, await files(folder)])));
    const code = result instanceof Error ? (Number.isInteger(result.code) ? result.code : null) : 0;
    const summary = checkSummary(code, outputs);
    if (code === null) throw new Error(summary);
    return {code, summary, stdout: result.stdout ?? "", output: `${result.stdout ?? ""}${result.stderr ?? ""}`, outputs};
  } finally {
    await rm(scratch, {recursive: true, force: true});
  }
}

test("output mounts land on folders the checkout does not have yet, and authored files stay immutable", {timeout: 60_000}, async (t) => {
  if (process.env[NESTED] === "1") return;
  await access(BWRAP).catch(() => assert.fail("The host arrangement needs bubblewrap at " + BWRAP));
  // A plain fixture folder, not a copy of this line: neither output folder exists yet. Git's one
  // read, check-ignore, answers in-process for an ignore list of dist/ and .vitr/; no repository
  // is created.
  const line = await workspace(t, "build-project");
  await writeFile(path.join(line, "README.md"), "authored\n");
  const ignored = ["dist/", ".vitr/"], calls = [];
  const git = async (args, cwd) => {
    calls.push(args);
    assert.equal(cwd, line);
    assert.deepEqual(args.slice(0, 3), ["check-ignore", "-q", "--"], `unexpected git ${args.join(" ")}`);
    return ignored.includes(args[3]);
  };
  for (const name of OUTPUTS) assert.equal(await present(path.join(line, name)), false, `${name} starts absent`);
  await assert.rejects(ensureOutput(line, "src", git), /tracked source/);
  const probe = "echo built > dist/probe && echo recorded > .vitr/probe && if echo changed > README.md; then exit 9; fi";
  const {code, summary, outputs} = await arranged(line, OUTPUTS, ["/bin/sh", "-c", probe], {git});
  assert.equal(code, 0, summary);
  assert.deepEqual(outputs, {".vitr": {probe: "recorded\n"}, dist: {probe: "built\n"}});
  assert.equal(await readFile(path.join(line, "README.md"), "utf8"), "authored\n");
  for (const name of OUTPUTS) assert.deepEqual(await readdir(path.join(line, name)), [], `${name} kept nothing in the checkout`);
  assert.deepEqual(calls, [["check-ignore", "-q", "--", "src/"], ["check-ignore", "-q", "--", ".vitr/"], ["check-ignore", "-q", "--", "dist/"]]);
});

test("release:check runs Vitr's deterministic gate with authored source read-only and fails closed", {timeout: 600_000}, async () => {
  // The nested gate runs this module again inside the arrangement; that run checks the rest.
  if (process.env[NESTED] === "1") return;
  await access(BWRAP).catch(() => assert.fail("The host arrangement needs bubblewrap at " + BWRAP));
  const line = fileURLToPath(root).replace(/\/$/, "");
  // The installed Vitr and the repository's object stores are the project's one checkout's.
  await exec(path.join(checkout, "tools/vitr"), ["--version"]);
  const venv = path.join(checkout, ".vitr/venv");
  // The installation's scripts name its real location; in a candidate copy .vitr/venv links there.
  const installed = await realpath(venv), extra = [[installed, installed], ...checkoutTools(line)];
  // A candidate copy's repository reads the line's objects through its alternates; keep them visible.
  const alternates = await readFile(path.join(checkout, ".git/objects/info/alternates"), "utf8").catch(() => "");
  for (const store of alternates.split("\n").filter(Boolean)) extra.push([store, store]);
  const head = (await exec("git", ["rev-parse", "HEAD"], {cwd: line})).stdout.trim();
  const status = (await exec("git", ["--no-optional-locks", "status", "--porcelain=v1", "--untracked-files=all"], {cwd: line})).stdout;
  // The gate the release:check script runs, over the empty range at HEAD: the arrangement and the
  // deterministic result are under test here, and the outer release check already runs the
  // unpublished range's specifications (the next test runs and records a nonempty range).
  const release = [path.join(line, "tools/vitr"), "check", "--base", head, "--context", "build"];

  const passing = await arranged(line, OUTPUTS, release, {venv, extra});
  assert.equal(passing.code, 0, "passing " + passing.summary);
  const result = gateJson(passing.stdout, passing.summary);
  assert.equal(result.step, "check");
  assert.equal(result.class, "deterministic");
  assert.equal(result.verdict, "APPROVED");
  assert.equal(result.commit, head);
  assert.deepEqual(result.problems, []);
  assert.deepEqual(result.specs, [], "the empty range at HEAD runs no specification");
  assert.ok(!/EROFS|EACCES/.test(passing.output), passing.summary + " permission error");
  assert.equal((await exec("git", ["rev-parse", "HEAD"], {cwd: line})).stdout.trim(), head);
  assert.equal((await exec("git", ["--no-optional-locks", "status", "--porcelain=v1", "--untracked-files=all"], {cwd: line})).stdout, status, "authored content unchanged");

  // An unknown range base fails rather than checking nothing.
  const unknown = await arranged(line, OUTPUTS, [path.join(line, "tools/vitr"), "check", "--base", "0".repeat(40), "--context", "build"], {venv, extra});
  assert.notEqual(unknown.code, 0, "unknown " + unknown.summary);
  // The build context refuses Vitr's model steps.
  const model = await arranged(line, OUTPUTS, [path.join(line, "tools/vitr"), "review", "--context", "build", "specs/none.json"], {venv, extra});
  assert.equal(model.code, 4, "model " + model.summary);
});

test("the gate runs and records a nonempty specification range's tests and fails closed without writable state", {timeout: 600_000}, async () => {
  if (process.env[NESTED] === "1") return;
  await access(BWRAP).catch(() => assert.fail("The host arrangement needs bubblewrap at " + BWRAP));
  const line = fileURLToPath(root).replace(/\/$/, "");
  // A controlled, nonempty range of the one checkout, read only: from just before the newest
  // commit that changed a specification to HEAD. Every specification it changed must run its tests.
  const git = async (...args) => (await exec("git", args, {cwd: line})).stdout.trim();
  const latest = await git("log", "-1", "--format=%H", "--", "specs/");
  const base = await git("rev-parse", `${latest}^`), head = await git("rev-parse", "HEAD");
  const changed = (await git("diff", "--name-only", "--diff-filter=AM", base, head, "--", "specs/")).split("\n").filter(Boolean);
  assert.ok(changed.length > 0, "the range changes a specification");
  const expected = await Promise.all(changed.map(async (name) => [name, JSON.parse(await git("show", `${head}:${name}`)).seal, "APPROVED"]));
  await exec(path.join(checkout, "tools/vitr"), ["--version"]);
  const venv = path.join(checkout, ".vitr/venv"), installed = await realpath(venv), extra = [[installed, installed], ...checkoutTools(line)];
  const alternates = await readFile(path.join(checkout, ".git/objects/info/alternates"), "utf8").catch(() => "");
  for (const store of alternates.split("\n").filter(Boolean)) extra.push([store, store]);
  const status = await git("--no-optional-locks", "status", "--porcelain=v1", "--untracked-files=all");
  const gate = [path.join(line, "tools/vitr"), "check", "--base", base, "--context", "build"];

  const passing = await arranged(line, [".vitr"], gate, {venv, extra});
  assert.equal(passing.code, 0, "passing " + passing.summary);
  const result = gateJson(passing.stdout, passing.summary);
  assert.equal(result.class, "deterministic");
  assert.equal(result.verdict, "APPROVED");
  assert.equal(result.commit, head);
  // A specification revised in place within the range lists its replaced predecessor, which Vitr
  // resolves from committed ancestry and never tests; each surviving tip runs its tests.
  const replaced = result.specs.filter((entry) => "replaced_by" in entry);
  for (const entry of replaced) assert.equal(entry.test ?? null, null, `${entry.path}: a replaced version runs no tests`);
  assert.deepEqual(result.specs.filter((entry) => !("replaced_by" in entry)).map(({path: name, seal, test: outcome}) => [name, seal, outcome]).sort(), expected.sort());
  const recorded = Object.entries(passing.outputs[".vitr"]).filter(([name]) => name.startsWith("tests/") && name.endsWith(".json"));
  assert.equal(recorded.length, changed.length, "the gate recorded each specification's test run");
  for (const [name, text] of recorded) {
    const record = gateJson(text, passing.summary);
    assert.equal(record.verdict, "APPROVED", name);
    assert.ok(record.tests.length > 0 && record.tests.every((run) => run.counts.tests > 0), `${name}: the specification's tests actually ran`);
  }

  // With Vitr's state folder read-only the gate cannot record its tests, and fails.
  const denied = await arranged(line, [], gate, {extra});
  assert.notEqual(denied.code, 0, "denied " + denied.summary);
  // A failing specification test fails the gate: every node process the tests start exits first.
  const failing = await arranged(line, [".vitr"], gate, {venv, extra, env: {NODE_OPTIONS: "--import=data:text/javascript,process.exit(9)"}});
  assert.notEqual(failing.code, 0, "failing " + failing.summary);
  assert.equal(gateJson(failing.stdout, failing.summary).verdict, "REJECTED");
  assert.equal(await git("rev-parse", "HEAD"), head);
  assert.equal(await git("--no-optional-locks", "status", "--porcelain=v1", "--untracked-files=all"), status, "the one checkout is unchanged");
});
