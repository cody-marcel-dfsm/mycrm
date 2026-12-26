// tools/release.py against an in-memory repository (tests/helpers/fake_git.py replaces the tool's
// one Git runner, its npm runner and its code digest): origin addressed by GitHub URLs, Vitr's
// own spec seal, stub Vitr receipts and run records, recorded product checks and a local
// stand-in for GitHub's public REST API. No Git repository is created.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";

import { FakeRepository, line, workspace } from "./helpers/fake-git.mjs";
import { vitrPython } from "./helpers/vitr-fixture.mjs";

const REPOSITORY = "synthetic/mycrm";
const HTTPS_URL = `https://github.com/${REPOSITORY}.git`;
const SSH_URL = `${["git", "github.com"].join("@")}:${REPOSITORY}.git`;
const CLIENTS = { claude: "clients/claude/plugins/my-crm", codex: "clients/codex/plugins/my-crm",
  copilot: "clients/copilot/products/my-crm", gemini: "clients/gemini/extensions/my-crm", muse: "clients/muse/plugins/my-crm" };
const HOST_MANIFESTS = { claude: [".claude-plugin/plugin.json"], codex: [".codex-plugin/plugin.json"], copilot: ["plugin.json"],
  gemini: ["gemini-extension.json"], muse: [".muse-plugin/plugin.json"] };
const SEAL = "import json, sys\nfrom vitr import spec\nprint(json.dumps(spec.sealed(json.loads(sys.stdin.read())), indent=2))\n";

function writeVersions(repo, version, { canonical = version, stale = null, generated = version, host = version, lock = version } = {}) {
  repo.write("package-lock.json", JSON.stringify({ name: "my-crm", version: lock, packages: { "": { version: lock } } }));
  repo.write("package.json", JSON.stringify({ name: "my-crm", version }, null, 2));
  for (const manifest of [".bos-product.json", ".claude-plugin/plugin.json", ".codex-plugin/plugin.json"]) {
    repo.write(`plugins/my-crm/${manifest}`, JSON.stringify({ name: "my-crm", version: manifest === stale ? "0.0.1" : canonical }));
  }
  for (const [client, prefix] of Object.entries(CLIENTS)) {
    repo.write(`${prefix}/.bos-product.json`, JSON.stringify({ name: "my-crm", client, version: generated }));
    for (const manifest of HOST_MANIFESTS[client]) repo.write(`${prefix}/${manifest}`, JSON.stringify({ name: "my-crm", version: host }));
  }
}

async function releaseRepository(t, { published: publishedVersion = "0.0.0" } = {}) {
  const repo = new FakeRepository(await workspace(t, "vitr-release"));
  const workdir = repo.workdir;
  repo.write("README.md", "synthetic\n");
  repo.write("source.mjs", "export default false;\n");
  repo.write("tests/fixed.test.mjs", "import test from 'node:test';test('fixed',()=>{});\n");
  writeVersions(repo, publishedVersion);
  const published = repo.commit(`published ${publishedVersion}`);
  // As in the canonical checkout: an HTTPS fetch URL and an SSH push URL for one repository.
  repo.config["remote.origin.url"] = [HTTPS_URL];
  repo.config["remote.origin.pushurl"] = [SSH_URL];
  repo.publish();
  repo.write("tools/release.py", "# the release tool\n");
  repo.publish("refs/heads/main", repo.commit("release tool"));
  const remoteMain = () => repo.remoteRef("refs/heads/main");
  const remoteRef = name => repo.remoteRef(name);
  const digest = commit => repo.codeDigest(commit);
  const write = (path, body) => repo.write(path, body);
  const commit = message => repo.commit(message);
  const seal = async (path, fields) => {
    const document = { kind: "vitr-spec/1", title: "Synthetic change", change_class: "bug_fix", base: published,
      scope: ["source.mjs", "tests/"], acceptance: [{ id: "A1", criterion: "Synthetic criterion" }],
      tests: [{ id: "T1", layer: "unit", target: "tests/fixed.test.mjs", covers: ["A1"], purpose: "Synthetic proof" }],
      data_types: [], findings: [], classifications: { api_version: "none", protected_effects: [], authentication: "none" },
      references: [], verdict: "APPROVED", stamp: { vitr: "synthetic", engine: "synthetic", model: "synthetic", time: "2026-11-28T00:00:00Z" },
      ...fields };
    const sealed = execFileSync(vitrPython, ["-I", "-c", SEAL], { input: JSON.stringify(document), encoding: "utf8" });
    repo.write(path, sealed);
    return JSON.parse(sealed);
  };
  const release = async (args, env = {}) => {
    if (args[0] === "version") await repo.materialize();
    const result = await repo.release(args, env);
    const output = result.stdout + result.stderr;
    if (result.code !== 0) return { code: result.code, output };
    return { code: 0, output, record: args[0] === "ci-base" ? result.stdout.trim() : JSON.parse(result.stdout) };
  };
  let runs = 0;
  // A completed Vitr review of `spec` for the candidate's code, as Vitr records it. Receipt
  // times increase with each review unless given; `name` sets the receipt's file name.
  const approve = async (spec, commit, { effects = [], approving = true, overrides = {}, receipt = {}, name = null } = {}) => {
    const id = `r${++runs}`;
    await mkdir(join(workdir, ".vitr/receipts"), { recursive: true });
    await mkdir(join(workdir, ".vitr/runs", id), { recursive: true });
    const record = { run: id, step: "review", status: "COMPLETE", verdict: "APPROVED", spec: spec.seal, commit,
      request_sha256: `request-${id}`, code_sha256: digest(commit),
      classifications: { api_version: "none", protected_effects: effects, authentication: "none" }, ...overrides };
    await writeFile(join(workdir, ".vitr/runs", id, "run.json"), JSON.stringify(record));
    await writeFile(join(workdir, ".vitr/receipts", `${name ?? id}.json`), JSON.stringify({ kind: "vitr-receipt/1", spec: spec.seal,
      commit, code_sha256: digest(commit), request_sha256: approving ? `request-${id}` : "request-unrecorded",
      time: `2026-12-05T00:00:${String(runs).padStart(2, "0")}Z`, ...receipt }));
    return record;
  };
  const clearReviews = () => Promise.all(["receipts", "runs"].map(name => rm(join(workdir, ".vitr", name), { recursive: true, force: true })));
  // A releasable candidate: a code change, its spec, the advanced version.
  const candidate = async ({ version = "0.0.1", effects = [], ...copies } = {}) => {
    repo.write("source.mjs", `export default ${JSON.stringify(version)};\n`);
    const spec = await seal(`specs/change-${version}.json`, { base: remoteMain(),
      classifications: { api_version: "none", protected_effects: effects, authentication: "none" } });
    writeVersions(repo, version, copies);
    return { spec, commit: repo.commit(`release ${version}`) };
  };
  // Another publisher advances origin's main past `at` with a commit of its own.
  const advanceOrigin = (at = remoteMain()) => {
    const moved = repo.commit("moved", { parents: [at] });
    repo.remote.refs["refs/heads/main"] = moved;
    return moved;
  };
  const checks = async () => [...repo.checks];
  return { repo, workdir, write, commit, seal, published, remoteMain, remoteRef, digest, release, approve, clearReviews,
    candidate, advanceOrigin, checks };
}

// Vitr's own deterministic range check, run in-process with its Git reads served from the fake
// repository and its test run recorded (the runner itself is My CRM's node-complete, tested apart).
const CHECK = `
import hashlib, json, sys, tomllib
from pathlib import Path
from vitr import config as configuration, gitio, steps
state = json.loads(sys.stdin.read())
root = Path(state["workdir"])
c = configuration.parse(root, tomllib.loads(Path(state["line"], "vitr.toml").read_text()))
commits = state["commits"]
def resolve(_root, revision):
    return state["head"] if revision == "HEAD" else revision
gitio.resolve = resolve
gitio.exists = lambda _root, commit: commit in commits
gitio.tree = lambda _root, commit: {p: hashlib.sha1(t.encode()).hexdigest() for p, t in commits[resolve(None, commit)]["files"].items()}
gitio.show = lambda _root, commit, path: commits[resolve(None, commit)]["files"][path].encode()
# The fake history carries no Spec: trailers, so no committed specification is named by a range commit.
gitio.own_commits = lambda *_args: []
steps._uncommitted = lambda config: []
ran = []
def candidate(config, commit):
    folder = root / "candidate"
    folder.mkdir(exist_ok=True)
    return folder
steps._candidate_copy = candidate
# A check runs each distinct target once and records each specification from those outcomes.
steps._run_targets = lambda config, commit, folder, targets, diagnostic_context=None: {target: {"outcome": "passed"} for target in targets}
def record_tests(config, document, commit, outcomes, seconds, context, uncommitted):
    ran.append(document["seal"])
    return {"verdict": "APPROVED"}
steps._record_tests = record_tests
result = steps.check(c, state["base"], "build")
result["ran"] = ran
print(json.dumps(result))
`;
const vitrCheck = (r, base) => JSON.parse(execFileSync(vitrPython, ["-I", "-c", CHECK], { encoding: "utf8",
  input: JSON.stringify({ workdir: r.workdir, line, commits: r.repo.commits, head: r.repo.resolve("HEAD"), base }) }));

async function statusServer(t, respond) {
  const server = createServer((request, response) => {
    const body = respond(new URL(request.url, "http://localhost"));
    response.writeHead(body === null ? 503 : 200, { "content-type": "application/json" });
    response.end(JSON.stringify(body ?? {}));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

const workflowRun = (commit, branch, fields = {}) => ({ id: 1, run_attempt: 1, head_sha: commit, head_branch: branch,
  event: "push", status: "completed", conclusion: "success", html_url: "https://example.invalid/run/1",
  repository: { full_name: REPOSITORY }, ...fields });
const testJob = (commit, fields = {}) => ({ jobs: [{ name: "test", head_sha: commit, status: "completed", conclusion: "success", ...fields }] });
// Answers the runs listing with `runs()` and a run's jobs with `jobs(id)`.
const ciServer = (t, commit, runs, jobs = () => testJob(commit)) => statusServer(t, url => {
  const match = url.pathname.match(/^\/repos\/synthetic\/mycrm\/actions\/runs\/(\d+)\/jobs$/);
  if (match) return jobs(Number(match[1]));
  assert.equal(url.pathname, `/repos/${REPOSITORY}/actions/workflows/ci.yml/runs`);
  assert.equal(url.searchParams.get("head_sha"), commit);
  assert.equal(url.searchParams.get("event"), "push");
  return runs(url);
});

test("release check identifies the failed target before a long process tail", () => {
  const probe = `
from tools import release
from pathlib import Path
from subprocess import CompletedProcess
import sys
def run(root, script):
    if script == "test":
        return CompletedProcess([], 7, sys.stdin.read(), "")
    raise AssertionError("unexpected subsequent check")
release.npm = run
try:
    release.safety_checks(Path.cwd())
except release.ReleaseError as error:
    print(str(error)[:450])
`;
  const run = message => execFileSync("python3", ["-B", "-c", probe], {
    cwd: line, encoding: "utf8", input: message + "\n" + "x".repeat(5000)
  });
  const summary = "CRM_GATE exit=1 target=tests/release-tooling.test.mjs tests=6 failed=2";
  const result = run("CRM_GATE exit=0 passed\nnot ok 3 - nested gate\n" + summary + " hidden");
  assert.ok(result.includes("exit=7") && result.includes(summary), result);
  assert.doesNotMatch(result, /hidden/);
  assert.doesNotMatch(run("CRM_GATE exit=1 target=tests/hidden.test.mjs tests=6 failed=1"), /hidden/);
  const report = run(["at tests/discovery-execution.test.mjs:12:9", "test at tests/build-project.test.mjs:4:9",
    "✖ hidden", "code: 'ERR_ASSERTION'", "test at tests/vitr-release.test.mjs:37:1", "code: 'hidden'"].join("\n"));
  assert.match(report, /tests\/build-project.test.mjs:4:9/);
  assert.match(report, /tests\/vitr-release.test.mjs:37:1/);
  assert.match(report, /ERR_ASSERTION/);
  assert.doesNotMatch(report, /hidden|discovery-execution/);
});

test("prepare checks versions, the receipt and the product checks, then pushes the exact release branch", { timeout: 120_000 }, async t => {
  const r = await releaseRepository(t);
  const { spec, commit } = await r.candidate();
  await r.approve(spec, commit);
  const baseline = r.remoteMain();
  const result = await r.release(["prepare", "--candidate", commit]);
  assert.equal(result.code, 0, result.output);
  assert.equal(result.record.kind, "mycrm-release/1");
  assert.equal(result.record.branch, "release/0.0.1");
  assert.equal(result.record.baseline, baseline);
  assert.equal(result.record.version, "0.0.1");
  assert.equal(result.record.published_version, "0.0.0");
  assert.equal(result.record.code_sha256, r.digest(commit));
  assert.deepEqual(result.record.safety_checks, ["test", "build", "check:release"]);
  assert.deepEqual(await r.checks(), ["test", "build", "check:release"]);
  assert.deepEqual(result.record.destination, { url: HTTPS_URL, push_url: SSH_URL, repository: REPOSITORY });
  assert.equal("protected_effects" in result.record, false);
  assert.equal("owner_instruction" in result.record, false);
  assert.equal(r.remoteRef("refs/heads/release/0.0.1"), commit);
  assert.equal(r.remoteMain(), baseline, "prepare never moves main");
  const again = await r.release(["prepare", "--candidate", commit]);
  assert.equal(again.code, 0, "preparing the same candidate again is idempotent");
});

test("prepare refuses an unfit checkout, a failing product check or a mismatched origin without pushing", { timeout: 180_000 }, async t => {
  const r = await releaseRepository(t);
  const { spec, commit } = await r.candidate();
  await r.approve(spec, commit);
  const refused = async (args, pattern, env) => {
    const result = await r.release(args, env);
    assert.notEqual(result.code, 0, result.output);
    assert.match(result.output, pattern);
    assert.equal(r.remoteRef("refs/heads/release/0.0.1"), null, "nothing was pushed");
  };
  await refused(["prepare", "--candidate", "main"], /full 40-character/);
  await refused(["prepare", "--candidate", r.published], /not the current main commit/);
  r.repo.untracked = ["stray.txt"];
  await refused(["prepare", "--candidate", commit], /not clean/);
  r.repo.untracked = [];
  r.repo.refs["refs/heads/side"] = commit;
  r.repo.head = "refs/heads/side";
  await refused(["prepare", "--candidate", commit], /canonical main/);
  r.repo.head = "refs/heads/main";
  delete r.repo.refs["refs/heads/side"];
  for (const name of ["test", "build", "check:release"]) {
    await refused(["prepare", "--candidate", commit], new RegExp(`npm run ${name} failed; nothing was pushed`), { FAIL_CHECK: name });
  }
  r.repo.config["remote.origin.pushurl"] = [`${["git", "github.com"].join("@")}:other/repository.git`];
  await refused(["prepare", "--candidate", commit], /push URL names a different repository/);
  r.repo.config["remote.origin.pushurl"].push(SSH_URL);
  await refused(["prepare", "--candidate", commit], /at most one push URL/);
  r.repo.config["remote.origin.pushurl"] = [SSH_URL];
  r.repo.config["remote.origin.url"] = ["https://example.invalid/synthetic/mycrm.git"];
  await refused(["prepare", "--candidate", commit], /not a GitHub repository/);
  r.repo.config["remote.origin.url"] = [HTTPS_URL];
  await r.clearReviews();
  await refused(["prepare", "--candidate", commit], /No approved Vitr receipt/);
});

test("prepare refuses an already published or diverged candidate", { timeout: 120_000 }, async t => {
  const r = await releaseRepository(t);
  let result = await r.release(["prepare", "--candidate", r.repo.resolve("HEAD")]);
  assert.notEqual(result.code, 0);
  assert.match(result.output, /already published main/);
  const { spec, commit } = await r.candidate();
  await r.approve(spec, commit);
  r.advanceOrigin();
  result = await r.release(["prepare", "--candidate", commit]);
  assert.notEqual(result.code, 0);
  assert.match(result.output, /does not fast-forward origin\/main/);
  assert.equal(r.remoteRef("refs/heads/release/0.0.1"), null);
});

test("prepare enforces an advancing release version consistent in every copy and never reuses a release branch", { timeout: 240_000 }, async t => {
  const r = await releaseRepository(t);
  const refused = async (fields, pattern) => {
    const { spec, commit } = await r.candidate(fields);
    await r.approve(spec, commit);
    const result = await r.release(["prepare", "--candidate", commit]);
    assert.notEqual(result.code, 0, result.output);
    assert.match(result.output, pattern);
    assert.deepEqual(await r.checks(), [], "no check ran and nothing was pushed");
  };
  await refused({ version: "0.0.0" }, /must advance the patch number past published 0\.0\.0/);
  await refused({ version: "0.1.1" }, /must be a 0\.0\.x version/);
  await refused({ version: "0.0" }, /canonical x\.y\.z/);
  await refused({ version: "0.0.2", lock: "0.0.1" }, /package-lock\.json does not carry the release version/);
  await refused({ version: "0.0.2", canonical: "0.0.1" }, /plugins\/my-crm\/\.bos-product\.json does not carry the release version/);
  for (const stale of [".claude-plugin/plugin.json", ".codex-plugin/plugin.json"]) {
    await refused({ version: "0.0.2", stale }, new RegExp(`plugins/my-crm/${stale.replace(/\./g, "\\.")} does not carry the release version`));
  }
  await refused({ version: "0.0.2", generated: "0.0.1" }, /generated claude package does not carry the release version/);
  await refused({ version: "0.0.2", host: "0.0.1" }, /clients\/claude\/plugins\/my-crm\/\.claude-plugin\/plugin\.json does not carry/);
  const { spec, commit } = await r.candidate({ version: "0.0.3" });
  await r.approve(spec, commit);
  r.repo.remote.refs["refs/heads/release/0.0.3"] = r.published;
  const result = await r.release(["prepare", "--candidate", commit]);
  assert.match(result.output, /release\/0\.0\.3 already exists/);
  assert.equal(r.remoteRef("refs/heads/release/0.0.3"), r.published);
});

test("every release is 0.0.N: a 0.2.62 baseline moves to 0.0.63 and later releases advance the 0.0.x patch", { timeout: 240_000 }, async t => {
  const r = await releaseRepository(t, { published: "0.2.62" });
  const refused = async (version, pattern) => {
    const { spec, commit } = await r.candidate({ version });
    await r.approve(spec, commit);
    const result = await r.release(["prepare", "--candidate", commit]);
    assert.notEqual(result.code, 0, result.output);
    assert.match(result.output, pattern);
    assert.equal(r.remoteRef(`refs/heads/release/${version}`), null, "nothing was pushed");
    assert.deepEqual(await r.checks(), [], "no check ran");
  };
  for (const version of ["0.1.0", "0.2.63", "0.3.0", "1.0.0"]) await refused(version, /must be a 0\.0\.x version/);
  for (const version of ["0.0.61", "0.0.62"]) await refused(version, /must advance the patch number past published 0\.2\.62/);
  const { spec, commit } = await r.candidate({ version: "0.0.63" });
  await r.approve(spec, commit);
  const result = await r.release(["prepare", "--candidate", commit]);
  assert.equal(result.code, 0, result.output);
  assert.equal(result.record.version, "0.0.63");
  assert.equal(result.record.published_version, "0.2.62");
  assert.equal(r.remoteRef("refs/heads/release/0.0.63"), commit);
});

test("prepare never moves a release ref created concurrently after its absence check", { timeout: 120_000 }, async t => {
  const r = await releaseRepository(t);
  const { spec, commit } = await r.candidate();
  await r.approve(spec, commit);
  // An ancestor of the candidate: an unconditional push would fast-forward it.
  r.repo.race = { ref: "refs/heads/release/0.0.1", at: r.published };
  const result = await r.release(["prepare", "--candidate", commit]);
  r.repo.race = null;
  assert.notEqual(result.code, 0, result.output);
  assert.match(result.output, /stale info|rejected/);
  assert.equal(r.remoteRef("refs/heads/release/0.0.1"), r.published, "the concurrent ref is kept");
  // A ref already at the candidate stays reusable.
  r.repo.remote.refs["refs/heads/release/0.0.1"] = commit;
  assert.equal(r.remoteRef("refs/heads/release/0.0.1"), commit);
  assert.equal((await r.release(["prepare", "--candidate", commit])).code, 0);
});

test("Vitr's receipt binds the candidate's code and needs its approving review record", { timeout: 240_000 }, async t => {
  const r = await releaseRepository(t);
  const { spec, commit } = await r.candidate();
  const refused = async pattern => {
    const result = await r.release(["prepare", "--candidate", commit]);
    assert.notEqual(result.code, 0, result.output);
    assert.match(result.output, pattern);
    assert.equal(r.remoteRef("refs/heads/release/0.0.1"), null);
  };
  // A receipt for other (stale) code does not cover the candidate.
  await r.approve(spec, r.published);
  await refused(/No approved Vitr receipt covers this candidate's code/);
  for (const receipt of [{ request_sha256: "" }, { time: "" }, { time: null }, { spec: "" }, { time: "not a time" },
    { time: "2026-12-05 00:00:01" }, { time: "2026-12-05T00:00:01+00:00" }, { time: "2026-13-05T00:00:01Z" }, { time: "2026-12-05T00:00:01.5Z" }]) {
    await r.clearReviews();
    await r.approve(spec, commit, { receipt });
    await refused(/Vitr receipt for this code is malformed/);
  }
  await r.clearReviews();
  await r.approve(spec, commit, { receipt: { kind: "my-crm.reviewer-approval/v2" } });
  await refused(/No approved Vitr receipt/);
  await r.clearReviews();
  await r.approve(spec, commit, { approving: false });
  await refused(/approving review's run record is missing or does not match/);
  for (const overrides of [{ spec: "0".repeat(64) }, { code_sha256: "0".repeat(64) }, { commit: r.published }, { verdict: "REJECTED" },
    { status: "INCOMPLETE" }, { step: "propose" }]) {
    await r.clearReviews();
    await r.approve(spec, commit, { overrides });
    await refused(/approving review's run record is missing or does not match/);
  }
});

test("prepare selects the newest receipt by its time, never by file name or specification", { timeout: 240_000 }, async t => {
  const r = await releaseRepository(t);
  const { spec, commit } = await r.candidate();
  // The older receipt sorts last by name and has no approving run; the newest sorts first and has one.
  await r.approve(spec, commit, { name: "zzzz", approving: false, receipt: { time: "2026-12-04T23:59:59Z" } });
  const newest = await r.approve(spec, commit, { name: "aaaa", receipt: { time: "2026-12-05T00:00:00Z" } });
  let result = await r.release(["prepare", "--candidate", commit]);
  assert.equal(result.code, 0, result.output);
  assert.equal(result.record.receipt, newest.request_sha256);
  // Reversed: the newest receipt (first by name) lacks its approving run, so the older one never stands in.
  await r.clearReviews();
  delete r.repo.remote.refs["refs/heads/release/0.0.1"];
  await r.approve(spec, commit, { name: "zzzz" });
  await r.approve(spec, commit, { name: "aaaa", approving: false });
  result = await r.release(["prepare", "--candidate", commit]);
  assert.notEqual(result.code, 0, result.output);
  assert.match(result.output, /approving review's run record is missing or does not match/);
  // A receipt whose specification is no longer in the range still covers the candidate's code.
  await r.clearReviews();
  const unrelated = await r.seal("specs/unrelated.json", { title: "Unrelated" });
  r.repo.remove("specs/unrelated.json");
  await r.approve(unrelated, commit);
  result = await r.release(["prepare", "--candidate", commit]);
  assert.equal(result.code, 0, result.output);
});

test("release version metadata is code, so a version-only release still needs its receipt", { timeout: 120_000 }, async t => {
  const r = await releaseRepository(t);
  writeVersions(r.repo, "0.0.1");
  const commit = r.commit("version only");
  const result = await r.release(["prepare", "--candidate", commit]);
  assert.notEqual(result.code, 0);
  assert.match(result.output, /No approved Vitr receipt/);
  assert.equal(r.remoteRef("refs/heads/release/0.0.1"), null);
});

// The build host's release-check evidence (pu-plugin-build-evidence/1), written outside the checkout.
async function buildEvidence(t, commit, fields = {}) {
  const folder = await workspace(t, "vitr-release-evidence");
  const path = join(folder, "bos-plugin-build-evidence.json");
  const text = JSON.stringify({ kind: "pu-plugin-build-evidence/1", project: "mycrm", submission: "synthetic", commit,
    host_contract_sha256: "a".repeat(64), problems: [],
    release_check: { category: "release_check", status: "PASSED", exit_code: 0, verdict: "APPROVED", base: null, specs: [],
      check_problems: [], stdout_sha256: "b".repeat(64) }, ...fields }, null, 2);
  await writeFile(path, text);
  return { path, sha256: createHash("sha256").update(text).digest("hex") };
}

test("a build agent's checkout detached at the candidate prepares on the build's evidence without a receipt", { timeout: 120_000 }, async t => {
  const r = await releaseRepository(t);
  const { commit } = await r.candidate();
  r.repo.checkout(commit);
  assert.equal(r.repo.head, commit, "HEAD is detached at the candidate");
  const evidence = await buildEvidence(t, commit);
  const result = await r.release(["prepare", "--candidate", commit, "--build-evidence", evidence.path]);
  assert.equal(result.code, 0, result.output);
  assert.equal(result.record.branch, "release/0.0.1");
  assert.deepEqual(result.record.build_evidence, { sha256: evidence.sha256, verdict: "APPROVED", problems: [] });
  assert.equal("receipt" in result.record, false, "the evidence stands in for the receipt");
  assert.deepEqual(result.record.safety_checks, ["test", "build", "check:release"]);
  assert.equal(r.remoteRef("refs/heads/release/0.0.1"), commit);
  // The clean-tree and HEAD checks still hold for a detached checkout.
  r.repo.untracked = ["stray.txt"];
  let refused = await r.release(["prepare", "--candidate", commit, "--build-evidence", evidence.path]);
  assert.notEqual(refused.code, 0);
  assert.match(refused.output, /not clean/);
  r.repo.untracked = [];
  r.repo.checkout(r.published);
  refused = await r.release(["prepare", "--candidate", commit, "--build-evidence", evidence.path]);
  assert.notEqual(refused.code, 0);
  assert.match(refused.output, /not the checked-out HEAD commit/);
});

test("a REJECTED release check and its problems are recorded, not refused", { timeout: 120_000 }, async t => {
  const r = await releaseRepository(t);
  const { commit } = await r.candidate();
  r.repo.checkout(commit);
  const problems = ["The release check failed"];
  const evidence = await buildEvidence(t, commit, { problems,
    release_check: { category: "release_check", status: "FAILED", exit_code: 1, verdict: "REJECTED", check_problems: ["T1 failed"] } });
  const result = await r.release(["prepare", "--candidate", commit, "--build-evidence", evidence.path]);
  assert.equal(result.code, 0, result.output);
  assert.deepEqual(result.record.build_evidence, { sha256: evidence.sha256, verdict: "REJECTED", problems });
  assert.equal(r.remoteRef("refs/heads/release/0.0.1"), commit);
});

test("malformed or missing release-check data and problems are recorded by the documented rule, never refused", { timeout: 240_000 }, async t => {
  const NOT_LIST = "The build evidence's problems are not a list";
  for (const [fields, verdict, problems] of [
    [{ release_check: null, problems: ["The build has no readable stage session"] }, null, ["The build has no readable stage session"]],
    [{ release_check: ["release_check"] }, null, []],
    [{ release_check: { category: "release_check", status: "PASSED" } }, null, []],
    [{ release_check: { category: "release_check", verdict: 1 } }, null, []],
    // A status inconsistent with the verdict is the host's to report; the verdict is recorded as given.
    [{ release_check: { category: "release_check", status: "FAILED", exit_code: 1, verdict: "APPROVED" } }, "APPROVED", []],
    [{ problems: undefined }, "APPROVED", [NOT_LIST]],
    [{ problems: "one problem" }, "APPROVED", [NOT_LIST]],
  ]) {
    const r = await releaseRepository(t);
    const { commit } = await r.candidate();
    r.repo.checkout(commit);
    const evidence = await buildEvidence(t, commit, fields);
    const result = await r.release(["prepare", "--candidate", commit, "--build-evidence", evidence.path]);
    assert.equal(result.code, 0, `${JSON.stringify(fields)}: ${result.output}`);
    assert.deepEqual(result.record.build_evidence, { sha256: evidence.sha256, verdict, problems }, JSON.stringify(fields));
  }
});

test("evidence of another kind, commit or project, or unreadable evidence, is refused without pushing", { timeout: 120_000 }, async t => {
  const r = await releaseRepository(t);
  const { commit } = await r.candidate();
  r.repo.checkout(commit);
  for (const [fields, pattern] of [[{ kind: "pu-plugin-build-evidence/2" }, /not pu-plugin-build-evidence\/1/],
    [{ commit: r.published }, /names another commit/], [{ project: "bosops" }, /names project 'bosops', not mycrm/]]) {
    const evidence = await buildEvidence(t, commit, fields);
    const result = await r.release(["prepare", "--candidate", commit, "--build-evidence", evidence.path]);
    assert.notEqual(result.code, 0, result.output);
    assert.match(result.output, pattern);
  }
  const folder = await workspace(t, "vitr-release-evidence");
  await writeFile(join(folder, "broken.json"), "{");
  for (const path of [join(folder, "broken.json"), join(folder, "missing.json")]) {
    const result = await r.release(["prepare", "--candidate", commit, "--build-evidence", path]);
    assert.notEqual(result.code, 0, result.output);
    assert.match(result.output, /build evidence is not readable JSON/);
  }
  await writeFile(join(folder, "list.json"), "[]");
  const listed = await r.release(["prepare", "--candidate", commit, "--build-evidence", join(folder, "list.json")]);
  assert.notEqual(listed.code, 0, listed.output);
  assert.match(listed.output, /not pu-plugin-build-evidence\/1/);
  assert.equal(r.remoteRef("refs/heads/release/0.0.1"), null, "nothing was pushed");
});

test("without --build-evidence a release still needs canonical main and an approved receipt", { timeout: 120_000 }, async t => {
  const r = await releaseRepository(t);
  const { spec, commit } = await r.candidate();
  r.repo.checkout(commit);
  let result = await r.release(["prepare", "--candidate", commit]);
  assert.notEqual(result.code, 0);
  assert.match(result.output, /canonical main checkout/);
  r.repo.checkout("refs/heads/main");
  result = await r.release(["prepare", "--candidate", commit]);
  assert.notEqual(result.code, 0);
  assert.match(result.output, /No approved Vitr receipt/);
  const receipt = await r.approve(spec, commit);
  result = await r.release(["prepare", "--candidate", commit]);
  assert.equal(result.code, 0, result.output);
  assert.equal(result.record.receipt, receipt.request_sha256);
  assert.equal("build_evidence" in result.record, false);
});

// Publishes a prepared candidate against a successful CI run on its release branch.
async function prepareAndPublish(t, r, commit) {
  const prepared = await r.release(["prepare", "--candidate", commit]);
  assert.equal(prepared.code, 0, prepared.output);
  assert.equal(r.remoteRef("refs/heads/release/0.0.1"), commit);
  const api = await ciServer(t, commit, () => ({ workflow_runs: [workflowRun(commit, "release/0.0.1")] }));
  const published = await r.release(["publish", "--candidate", commit, "--deadline", "5", "--interval", "0.05"], { RELEASE_GITHUB_API: api });
  assert.equal(published.code, 0, published.output);
  assert.equal(r.remoteMain(), commit);
  for (const record of [prepared.record, published.record]) {
    assert.equal("protected_effects" in record, false);
    assert.equal("owner_instruction" in record, false);
  }
  assert.ok(published.record.receipt.startsWith("request-"));
  return published;
}

test("a range whose specifications and review classify protected effects prepares and publishes with no owner record", { timeout: 240_000 }, async t => {
  const r = await releaseRepository(t);
  const baseline = r.remoteMain();
  // The first spec version lists an effect; a later revision drops it. Both versions are in range.
  r.write("source.mjs", "export default 'protected';\n");
  await r.seal("specs/change.json", { base: baseline, classifications: { api_version: "none", protected_effects: ["credential-trust"], authentication: "authentication" } });
  r.commit("protected change");
  const spec = await r.seal("specs/change.json", { base: baseline, title: "Revised",
    classifications: { api_version: "none", protected_effects: ["permission-authority"], authentication: "none" } });
  writeVersions(r.repo, "0.0.1");
  const commit = r.commit("revise the spec and release 0.0.1");
  await r.approve(spec, commit, { effects: ["tenant-isolation"] });
  await prepareAndPublish(t, r, commit);
});

test("an obsolete malformed specification version in the range never stops the release; CI still checks the candidate's specs", { timeout: 240_000 }, async t => {
  const r = await releaseRepository(t);
  const baseline = r.remoteMain();
  r.write("source.mjs", "export default 'malformed history';\n");
  r.write("specs/change.json", "{ not a specification");
  r.commit("an unreadable specification version");
  // CI's deterministic build check rejects a malformed specification present at a candidate.
  const malformed = vitrCheck(r, baseline);
  assert.equal(malformed.verdict, "REJECTED", JSON.stringify(malformed));
  assert.match(malformed.specs[0].problems[0], /not a readable JSON specification/);
  assert.deepEqual(malformed.ran, [], "no test runs for an unreadable specification");
  const spec = await r.seal("specs/change.json", { base: baseline });
  writeVersions(r.repo, "0.0.1");
  const commit = r.commit("replace it with the sealed specification and release 0.0.1");
  const checked = vitrCheck(r, baseline);
  assert.equal(checked.verdict, "APPROVED", JSON.stringify(checked));
  assert.deepEqual(checked.specs.map(entry => [entry.path, entry.seal]), [["specs/change.json", spec.seal]]);
  assert.deepEqual(checked.ran, [spec.seal], "the candidate's specification's tests are run");
  await r.approve(spec, commit);
  await prepareAndPublish(t, r, commit);
});

test("an ordinary release publishes, and publish takes no owner-instruction option", { timeout: 120_000 }, async t => {
  const r = await releaseRepository(t);
  const { spec, commit } = await r.candidate();
  await r.approve(spec, commit);
  assert.equal((await r.release(["prepare", "--candidate", commit])).code, 0);
  const refused = await r.release(["publish", "--candidate", commit, "--owner-instruction", "record.json", "--deadline", "1"]);
  assert.notEqual(refused.code, 0);
  assert.match(refused.output, /unrecognized arguments: --owner-instruction/);
  const api = await ciServer(t, commit, () => ({ workflow_runs: [workflowRun(commit, "release/0.0.1")] }));
  const result = await r.release(["publish", "--candidate", commit, "--deadline", "5", "--interval", "0.05"], { RELEASE_GITHUB_API: api });
  assert.equal(result.code, 0, result.output);
  assert.equal("owner_instruction" in result.record, false);
  assert.equal(r.remoteMain(), commit);
});

test("publish refuses a destination that changed after preparation", { timeout: 120_000 }, async t => {
  const r = await releaseRepository(t);
  const { spec, commit } = await r.candidate();
  await r.approve(spec, commit);
  assert.equal((await r.release(["prepare", "--candidate", commit])).code, 0);
  const baseline = r.remoteMain();
  r.repo.config["remote.origin.pushurl"] = [`${["git", "github.com"].join("@")}:other/repository.git`];
  const api = await ciServer(t, commit, () => ({ workflow_runs: [workflowRun(commit, "release/0.0.1")] }));
  const result = await r.release(["publish", "--candidate", commit, "--deadline", "5", "--interval", "0.05"], { RELEASE_GITHUB_API: api });
  assert.notEqual(result.code, 0);
  assert.match(result.output, /push URL names a different repository|destination changed since preparation/);
  assert.equal(r.remoteMain(), baseline);
});

test("publish waits for the exact commit's newest CI run and its test job, then fast-forwards main and reads it back", { timeout: 180_000 }, async t => {
  const r = await releaseRepository(t);
  const { spec, commit } = await r.candidate();
  await r.approve(spec, commit);
  assert.match((await r.release(["publish", "--candidate", commit])).output, /No prepared release/);
  assert.equal((await r.release(["prepare", "--candidate", commit])).code, 0);
  const branch = "release/0.0.1";
  const baseline = r.remoteMain();
  let responses = [], jobs = () => testJob(commit);
  const api = await ciServer(t, commit, url => {
    assert.equal(url.searchParams.get("branch"), branch);
    return responses.length > 1 ? responses.shift() : responses[0];
  }, id => jobs(id));
  const publish = (deadline = "5") => r.release(["publish", "--candidate", commit, "--deadline", deadline, "--interval", "0.05"],
    { RELEASE_GITHUB_API: api });

  // Runs for other commits, branches, events or repositories never count.
  responses = [{ workflow_runs: [workflowRun("0".repeat(40), branch), workflowRun(commit, "main"),
    workflowRun(commit, branch, { event: "pull_request" }), workflowRun(commit, branch, { repository: { full_name: "other/fork" } })] }];
  assert.match((await publish("1")).output, /did not succeed .* within 1 s/);
  // An older success never stands in for a newer run still in progress.
  responses = [{ workflow_runs: [workflowRun(commit, branch), workflowRun(commit, branch, { id: 2, status: "in_progress", conclusion: null })] }];
  assert.match((await publish("1")).output, /newest run is in_progress/);
  for (const conclusion of ["failure", "cancelled", "skipped"]) {
    responses = [{ workflow_runs: [workflowRun(commit, branch, { id: 3, conclusion })] }];
    assert.match((await publish()).output, new RegExp(`concluded ${conclusion}`));
  }
  // A successful run without a successful test job does not count.
  responses = [{ workflow_runs: [workflowRun(commit, branch, { id: 5 })] }];
  for (const body of [{ jobs: [] }, testJob(commit, { conclusion: "skipped" }), testJob(commit, { name: "other" }), testJob("0".repeat(40))]) {
    jobs = () => body;
    assert.match((await publish()).output, /no successful test job/);
  }
  jobs = () => testJob(commit);
  responses = [null];
  assert.match((await publish("1")).output, /status read failed/);
  assert.equal(r.remoteMain(), baseline, "main never moved");

  responses = [{ workflow_runs: [] }, { workflow_runs: [workflowRun(commit, branch, { id: 6, status: "queued", conclusion: null })] },
    { workflow_runs: [workflowRun(commit, branch, { id: 6 })] }];
  const result = await publish();
  assert.equal(result.code, 0, result.output);
  assert.equal(result.record.main, commit);
  assert.equal(r.remoteMain(), commit);
  assert.equal(r.repo.refs["refs/remotes/origin/main"], commit);
  assert.ok(r.repo.commits[commit].parents.includes(baseline), "a fast-forward");
  assert.ok(r.repo.calls.some(call => call.join(" ") === `push --quiet --force-with-lease=refs/heads/main:${baseline} origin ${commit}:refs/heads/main`),
    "main moved only under the lease on the prepared baseline");
});

test("publish refuses when remote main moved after preparation", { timeout: 120_000 }, async t => {
  const r = await releaseRepository(t);
  const { spec, commit } = await r.candidate();
  await r.approve(spec, commit);
  assert.equal((await r.release(["prepare", "--candidate", commit])).code, 0);
  r.advanceOrigin();
  const movedMain = r.remoteMain();
  const api = await ciServer(t, commit, () => ({ workflow_runs: [workflowRun(commit, "release/0.0.1")] }));
  const result = await r.release(["publish", "--candidate", commit, "--deadline", "5", "--interval", "0.05"], { RELEASE_GITHUB_API: api });
  assert.notEqual(result.code, 0);
  assert.equal(r.remoteMain(), movedMain, "the lease refused to overwrite the moved main");
});

test("status reports where main stands against origin/main", { timeout: 60_000 }, async t => {
  const r = await releaseRepository(t);
  assert.equal((await r.release(["status"])).record.state, "NO_CHANGES");
  r.write("source.mjs", "export default 'next';\n");
  assert.equal((await r.release(["status"])).record.state, "PREPARE");
  r.commit("next");
  assert.equal((await r.release(["status"])).record.state, "PREPARE");
  r.advanceOrigin(r.published);
  r.repo.refs["refs/remotes/origin/main"] = r.remoteMain();
  assert.equal((await r.release(["status"])).record.state, "INTEGRATE");
  delete r.repo.refs["refs/remotes/origin/main"];
  assert.equal((await r.release(["status"])).record.state, "BASELINE_UNAVAILABLE");
});

test("the release tool's version copies are exactly this repository's versioned manifests", () => {
  // -B: importing the tool must not write tools/__pycache__ into the checkout other tests watch.
  const program = "import json,sys,importlib.util\nspec=importlib.util.spec_from_file_location('release',sys.argv[1]+'/tools/release.py')\n" +
    "m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)\n" +
    "paths=[m.CANONICAL+'/'+p for p in m.CANONICAL_MANIFESTS]+[m.CLIENTS[c]+'/'+p for c in m.CLIENTS for p in ('.bos-product.json',)+m.HOST_MANIFESTS[c]]\n" +
    "print(json.dumps(paths))";
  const paths = JSON.parse(execFileSync("python3", ["-B", "-c", program, line], { encoding: "utf8" }));
  const version = JSON.parse(execFileSync("git", ["show", "HEAD:package.json"], { cwd: line, encoding: "utf8" })).version;
  const versioned = execFileSync("git", ["grep", "-l", `"version": "${version}"`, "HEAD", "--", "plugins", "clients"], { cwd: line, encoding: "utf8" })
    .split("\n").filter(Boolean).map(name => name.replace(/^HEAD:/, ""));
  assert.deepEqual([...paths].sort(), [...versioned].sort());
});

test("version advances only the last 0.0.x component past published main's and regenerates the clients", { timeout: 120_000 }, async t => {
  const r = await releaseRepository(t, { published: "0.0.5" });
  const copies = ["package.json", "package-lock.json", ...[".bos-product.json", ".claude-plugin/plugin.json", ".codex-plugin/plugin.json"]
    .map(name => `plugins/my-crm/${name}`)];
  const versions = async () => Promise.all(copies.map(async path => JSON.parse(await readFile(join(r.workdir, path), "utf8")).version));
  const advanced = await r.release(["version"]);
  assert.equal(advanced.code, 0, advanced.output);
  assert.deepEqual(advanced.record, { version: "0.0.6", published_version: "0.0.5" });
  assert.deepEqual(await versions(), Array(copies.length).fill("0.0.6"));
  assert.equal(JSON.parse(await readFile(join(r.workdir, "package-lock.json"), "utf8")).packages[""].version, "0.0.6");
  assert.deepEqual(await r.checks(), ["build:clients"], "the clients are regenerated from the canonical version");
  // Deterministic: a version already past published main's stays as it is.
  const again = await r.release(["version"]);
  assert.deepEqual(again.record, { version: "0.0.6", published_version: "0.0.5" });
  writeVersions(r.repo, "0.0.9");
  assert.equal((await r.release(["version"])).record.version, "0.0.9");
  // No path changes another component: a version off the 0.0.x line is refused and left untouched.
  for (const version of ["0.1.0", "1.0.0"]) {
    writeVersions(r.repo, version);
    const refused = await r.release(["version"]);
    assert.equal(refused.code, 1);
    assert.match(refused.output, /Versions stay on the 0\.0\.x line/);
    assert.deepEqual(await versions(), Array(copies.length).fill(version));
  }
});

test("the release tool's version code changes only the patch number and no code writes a public API contract version", async () => {
  const program = "import json,sys\nsys.path.insert(0,sys.argv[1])\nimport release\nout=[release.next_version(c,p) for c,p in json.loads(sys.argv[2])]\n" +
    "errors=[]\nfor c,p in json.loads(sys.argv[3]):\n  try: release.next_version(c,p)\n  except release.ReleaseError as e: errors.append(str(e))\nprint(json.dumps([out,len(errors)]))";
  const [out, refused] = JSON.parse(execFileSync("python3", ["-B", "-I", "-c", program, join(line, "tools"),
    JSON.stringify([["0.0.66", "0.0.66"], ["0.0.68", "0.0.66"], ["0.0.1", "0.0.9"], ["0.0.0", "0.0.0"]]),
    JSON.stringify([["0.1.0", "0.0.66"], ["1.0.0", "0.0.66"], ["0.0.67", "0.1.0"], ["0.0.67", "1.0.0"]])], { encoding: "utf8" }));
  assert.deepEqual(out, ["0.0.67", "0.0.68", "0.0.10", "0.0.1"]);
  assert.equal(refused, 4);
  const source = await readFile(join(line, "tools/release.py"), "utf8");
  assert.doesNotMatch(source, /(?:major|minor)\s*\+\s*1|\{(?:major|minor) \+/, "no path increments the major or minor component");
  const tracked = execFileSync("git", ["ls-files", "src", "scripts", "tools"], { cwd: line, encoding: "utf8" }).split("\n")
    .filter(path => /\.(?:mjs|js|py)$/.test(path));
  for (const path of tracked) {
    const text = await readFile(join(line, path), "utf8");
    assert.doesNotMatch(text, /(?:contract_version|api_?version)\s*(?:=(?!=)|:\s*[`'"][^`'"]*\$\{)|\/v\$\{|\bv\d+\s*\+\s*1/i, `${path} writes no public API contract version`);
  }
});
