// CI runs the product checks and Vitr's deterministic range gate; tools/release.py ci-base
// resolves the range from the GitHub event and fails when no base can be established.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { FakeRepository, line, workspace } from "./helpers/fake-git.mjs";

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

// An in-memory history (tests/helpers/fake_git.py): main m1-m2-m3 with origin/main at m2 and a
// feature commit h1 on m1. No Git repository is created.
async function history(t) {
  const repo = new FakeRepository(await workspace(t, "vitr-ci"));
  const commit = message => repo.commit(message);
  const m1 = commit("m1"), m2 = commit("m2"), m3 = commit("m3");
  repo.refs["refs/remotes/origin/main"] = m2;
  repo.head = "refs/heads/feature";
  repo.refs["refs/heads/feature"] = m1;
  const h1 = commit("h1");
  repo.head = "refs/heads/main";
  const base = async (event, ref = "refs/heads/main", { at = "main", raw } = {}) => {
    repo.head = repo.resolve(at);
    const path = join(repo.workdir, "event.json");
    await writeFile(path, raw ?? JSON.stringify(event));
    const done = await repo.release(["ci-base"], { GITHUB_EVENT_PATH: path, GITHUB_REF: ref });
    return { code: done.code, base: done.stdout.trim(), error: done.stderr };
  };
  return { repo, base, m1, m2, m3, h1 };
}

test("the range starts at the pull request's merge base, the pushed main's previous head or origin/main", async t => {
  const h = await history(t);
  // A pull request whose base branch moved on: the merge base, not the moved tip.
  assert.deepEqual(await h.base({ pull_request: { base: { sha: h.m3 } } }, "refs/pull/1/merge", { at: h.h1 }), { code: 0, base: h.m1, error: "" });
  // A push to main of one commit, and of several.
  assert.equal((await h.base({ before: h.m2 }, "refs/heads/main", { at: h.m3 })).base, h.m2);
  assert.equal((await h.base({ before: h.m1 }, "refs/heads/main", { at: h.m3 })).base, h.m1);
  // A release branch, a newly created branch and a zero previous head start at origin/main.
  assert.equal((await h.base({ before: h.m2, created: false }, "refs/heads/release/1.0.1", { at: h.m3 })).base, h.m2);
  assert.equal((await h.base({ before: h.m1 }, "refs/heads/release/1.0.1", { at: h.m3 })).base, h.m2, "a release branch ignores its own before");
  assert.equal((await h.base({ before: ZERO, created: true }, "refs/heads/release/1.0.2", { at: h.m3 })).base, h.m2);
  assert.equal((await h.base({ before: ZERO }, "refs/heads/main", { at: h.m3 })).base, h.m2);
});

test("an unavailable, unknown or unrelated range base fails instead of shrinking the range", async t => {
  const h = await history(t);
  const failed = (result, pattern) => {
    assert.equal(result.code, 1, result.base);
    assert.equal(result.base, "");
    assert.match(result.error, pattern);
  };
  failed(await h.base({}, "refs/heads/main", { at: h.m3 }), /range base is unavailable/);
  failed(await h.base({ before: "f".repeat(40) }, "refs/heads/main", { at: h.m3 }), /range base is unavailable/);
  failed(await h.base({ before: "not-a-commit" }, "refs/heads/main", { at: h.m3 }), /range base is unavailable/);
  failed(await h.base({ before: h.h1 }, "refs/heads/main", { at: h.m3 }), /is not an ancestor/);
  failed(await h.base({ pull_request: { base: {} } }, "refs/pull/1/merge", { at: h.h1 }), /range base is unavailable/);
  failed(await h.base(null, "refs/heads/main", { at: h.m3, raw: "{not json" }), /GitHub event is unreadable/);
  delete h.repo.refs["refs/remotes/origin/main"];
  failed(await h.base({ before: ZERO, created: true }, "refs/heads/release/1.0.1", { at: h.m3 }), /failed|unavailable/);
  const missing = await h.repo.release(["ci-base"], { GITHUB_EVENT_PATH: join(h.repo.workdir, "absent.json") });
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /GitHub event is unreadable/);
});
