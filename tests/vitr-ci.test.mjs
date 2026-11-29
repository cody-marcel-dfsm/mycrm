// CI runs the product checks and Vitr's deterministic range gate; tools/release.py ci-base
// resolves the range from the GitHub event and fails when no base can be established.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { line } from "./helpers/vitr-fixture.mjs";

const workflow = await readFile(join(line, ".github/workflows/ci.yml"), "utf8");
const ZERO = "0".repeat(40);

test("ci.yml keeps its name and test job and runs on main, release branches and pull requests", () => {
  assert.match(workflow, /^name: ci$/m);
  assert.match(workflow, /^on:\n  pull_request:\n  push:\n    branches: \[main, 'release\/\*'\]$/m);
  assert.match(workflow, /^jobs:\n  test:\n/m);
  assert.match(workflow, /fetch-depth: 0/);
  assert.match(workflow, /ref: \$\{\{ github\.event\.pull_request\.head\.sha \|\| github\.sha \}\}/);
  assert.match(workflow, /^permissions:\n  contents: read$/m);
});

test("ci.yml runs the product checks, the release package check and Vitr's range gate without a model step", async () => {
  const steps = ["run: tools/vitr --version", "node-version: 20", "run: node --version && node --test tests/vitr-node-runner.test.mjs",
    "node-version: 22", "run: npm ci", "run: npm test", "run: npm run build && npm run check:release",
    'base="$(python3 tools/release.py ci-base)"', 'echo "RANGE_BASE=$base" >> "$GITHUB_ENV"',
    'run: tools/vitr check --base "$RANGE_BASE" --context build'];
  let previous = -1;
  for (const step of steps) {
    const at = workflow.indexOf(step);
    assert.ok(at > previous, `${step} runs in order`);
    previous = at;
  }
  assert.match(workflow, /apt-get install -y -q bubblewrap/, "the build-host arrangement tests can run");
  assert.doesNotMatch(workflow, /vitr (propose|review|ask)|codex|claude|oracle|release-validation|validation-ready/i);
  const scripts = JSON.parse(await readFile(join(line, "package.json"), "utf8")).scripts;
  assert.match(scripts.test, /check:privacy.*check:boundary.*check:contracts.*check:clients.*node --test tests\/\*\.test\.mjs/);
});

async function history(t) {
  const repo = await mkdtemp(join(tmpdir(), "mycrm-ci-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.name", "Synthetic");
  git("config", "user.email", "synthetic@example.invalid");
  const commit = message => { git("commit", "--quiet", "--allow-empty", "-m", message); return git("rev-parse", "HEAD"); };
  const m1 = commit("m1"), m2 = commit("m2"), m3 = commit("m3");
  git("update-ref", "refs/remotes/origin/main", m2);
  git("switch", "--quiet", "-c", "feature", m1);
  const h1 = commit("h1");
  git("switch", "--quiet", "main");
  const base = (event, ref = "refs/heads/main", { at = "main", raw } = {}) => {
    git("switch", "--quiet", "--detach", at);
    const path = join(repo, ".git", "event.json");
    execFileSync("sh", ["-c", `cat > "${path}"`], { input: raw ?? JSON.stringify(event) });
    const done = spawnSync("python3", [join(line, "tools/release.py"), "ci-base"], { cwd: repo, encoding: "utf8",
      env: { ...process.env, GITHUB_EVENT_PATH: path, GITHUB_REF: ref } });
    return { code: done.status, base: done.stdout.trim(), error: done.stderr };
  };
  return { repo, git, base, m1, m2, m3, h1 };
}

test("the range starts at the pull request's merge base, the pushed main's previous head or origin/main", async t => {
  const h = await history(t);
  // A pull request whose base branch moved on: the merge base, not the moved tip.
  assert.deepEqual(h.base({ pull_request: { base: { sha: h.m3 } } }, "refs/pull/1/merge", { at: h.h1 }), { code: 0, base: h.m1, error: "" });
  // A push to main of one commit, and of several.
  assert.equal(h.base({ before: h.m2 }, "refs/heads/main", { at: h.m3 }).base, h.m2);
  assert.equal(h.base({ before: h.m1 }, "refs/heads/main", { at: h.m3 }).base, h.m1);
  // A release branch, a newly created branch and a zero previous head start at origin/main.
  assert.equal(h.base({ before: h.m2, created: false }, "refs/heads/release/1.0.1", { at: h.m3 }).base, h.m2);
  assert.equal(h.base({ before: h.m1 }, "refs/heads/release/1.0.1", { at: h.m3 }).base, h.m2, "a release branch ignores its own before");
  assert.equal(h.base({ before: ZERO, created: true }, "refs/heads/release/1.0.2", { at: h.m3 }).base, h.m2);
  assert.equal(h.base({ before: ZERO }, "refs/heads/main", { at: h.m3 }).base, h.m2);
});

test("an unavailable, unknown or unrelated range base fails instead of shrinking the range", async t => {
  const h = await history(t);
  const failed = (result, pattern) => {
    assert.equal(result.code, 1, result.base);
    assert.equal(result.base, "");
    assert.match(result.error, pattern);
  };
  failed(h.base({}, "refs/heads/main", { at: h.m3 }), /range base is unavailable/);
  failed(h.base({ before: "f".repeat(40) }, "refs/heads/main", { at: h.m3 }), /range base is unavailable/);
  failed(h.base({ before: "not-a-commit" }, "refs/heads/main", { at: h.m3 }), /range base is unavailable/);
  failed(h.base({ before: h.h1 }, "refs/heads/main", { at: h.m3 }), /is not an ancestor/);
  failed(h.base({ pull_request: { base: {} } }, "refs/pull/1/merge", { at: h.h1 }), /range base is unavailable/);
  failed(h.base(null, "refs/heads/main", { at: h.m3, raw: "{not json" }), /GitHub event is unreadable/);
  h.git("update-ref", "-d", "refs/remotes/origin/main");
  failed(h.base({ before: ZERO, created: true }, "refs/heads/release/1.0.1", { at: h.m3 }), /failed|unavailable/);
  const missing = spawnSync("python3", [join(line, "tools/release.py"), "ci-base"], { cwd: h.repo, encoding: "utf8",
    env: { ...process.env, GITHUB_EVENT_PATH: join(h.repo, "absent.json") } });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /GitHub event is unreadable/);
});
