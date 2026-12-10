// Owner direction, Cody, 2026-11-30 and 2026-12-02: "There should never be a need to merge code."
// Canonical main syncs by a guarded linear replay of its unprotected commits onto the fetched
// origin/main. The instructions say so in every copy, and the documented sync block itself
// replays in order, or stops before rebasing when a commit to replay is already protected.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { line } from "./helpers/vitr-fixture.mjs";

const read = path => readFile(join(line, path), "utf8");
const flat = text => text.replace(/\s+/g, " ");
const SKILLS = ["my-crm-implementation", "ship-it"];
const GUARD = 'test "$(git rev-list origin/main..main)" = "$(git rev-list main --not --remotes --tags)"';
// Any git merge command except git merge-base.
const MERGE_COMMAND = /git merge(?!-base)\b/;

function section(text, start, end) {
  const from = text.indexOf(start);
  assert.ok(from >= 0, `missing ${start}`);
  const to = end ? text.indexOf(end, from + start.length) : text.length;
  assert.ok(to > from, `missing ${end} after ${start}`);
  return text.slice(from, to);
}

function syncBlock(skill) {
  const step = section(skill, "## 1. Sync in and record the base", "## 2.");
  const block = /```sh\n([\s\S]*?)```/.exec(step);
  assert.ok(block, "step 1 carries the sync block");
  return block[1];
}

test("every copy of the instructions states the guarded linear replay and no merge sync", async () => {
  for (const name of SKILLS) {
    const canonical = await read(`.agents/skills/${name}/SKILL.md`);
    assert.equal(await read(`.claude/skills/${name}/SKILL.md`), canonical, `${name} mirror is identical`);
    assert.doesNotMatch(canonical, MERGE_COMMAND, `${name} names no merge command`);
    assert.doesNotMatch(canonical, /[Rr]esolve a merge|integrate `?origin\/main/, `${name} describes replay, not integration`);
  }

  const implementation = await read(".agents/skills/my-crm-implementation/SKILL.md");
  const block = syncBlock(implementation);
  assert.match(block, /^git fetch --all --tags &&$/m);
  assert.ok(block.includes(`${GUARD} &&\ngit rebase origin/main`), "the guard compares the replay range with the unprotected commits and gates the replay");
  // Everything after the status listing is one && chain, so no later command overwrites a failure.
  const chain = block.split("\n").filter(Boolean).slice(1);
  assert.ok(chain.slice(0, -1).every(command => /&&\s*(?:#.*)?$/.test(command)), "fetch through the ancestry check form one chain");
  assert.match(block, /^git rebase origin\/main\b/m);
  assert.match(block, /^git merge-base --is-ancestor origin\/main HEAD\b/m);
  assert.ok(block.indexOf("git fetch --all --tags") < block.indexOf(GUARD) && block.indexOf(GUARD) < block.indexOf("git rebase origin/main"),
    "fetch, then guard, then replay");
  const step1 = flat(section(implementation, "## 1. Sync in and record the base", "## 2."));
  for (const rule of ["`origin/main..main`", "in their existing order", "Resolve a conflict inside the replayed commit",
    "rerun the affected tests", "stops before the replay", "concrete blocker on your feedback item", "creates no merge commit"]) {
    assert.ok(step1.includes(rule), `step 1: ${rule}`);
  }
  const step3 = flat(section(implementation, "## 3. Build and commit", "## 4."));
  assert.ok(step3.includes("Protected commits stay exactly as published"), "step 3 keeps protected history");
  assert.ok(step3.includes("the sync's guarded `git rebase origin/main` is the one replay"), "step 3 names the one replay");
  const step6 = flat(section(implementation, "## 6. Re-sync and ship"));
  for (const rule of ["`git rebase origin/main`", "reruns its specification's tests and its own `tools/vitr review`",
    "Earlier receipts stay as written"]) {
    assert.ok(step6.includes(rule), `step 6: ${rule}`);
  }

  const ship = flat(await read(".agents/skills/ship-it/SKILL.md"));
  assert.ok(ship.includes("`INTEGRATE` means sync first through the implementation skill's step 1"), "ship-it routes INTEGRATE to the replay");
  assert.ok(ship.includes("`git rebase origin/main`"), "ship-it names the replay");

  const agents = flat(await read("AGENTS.md"));
  assert.doesNotMatch(agents, MERGE_COMMAND);
  for (const rule of ["`git fetch --all --tags`", "`git rebase origin/main`", "`origin/main..main`", "in their existing order",
    "Protected commits stay exactly as published", "no published ref ever receives a non-fast-forward update",
    "lease-protected creation of a new `release/<version>` ref and its verified fast-forward of `main`",
    "concrete blocker on your feedback item"]) {
    assert.ok(agents.includes(rule), `AGENTS.md: ${rule}`);
  }

  const reviewer = flat(section(await read("tools/vitr-reviewer.md"), "- **Git history.**", "- **Builds and spending.**"));
  for (const rule of ["protected commit", "non-fast-forward update of a published ref", "guarded `git rebase origin/main`",
    "lease-protected", "merge commit"]) {
    assert.ok(reviewer.includes(rule), `reviewer Git history: ${rule}`);
  }
});

// Synthetic repositories: a bare origin, a canonical checkout and a second clone that advances origin/main.
async function arrangement(t) {
  const root = await mkdtemp(join(tmpdir(), "mycrm-linear-replay-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Synthetic",
    GIT_AUTHOR_EMAIL: "synthetic@example.invalid", GIT_COMMITTER_NAME: "Synthetic", GIT_COMMITTER_EMAIL: "synthetic@example.invalid" };
  const at = dir => (...args) => execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args],
    { cwd: join(root, dir), env, encoding: "utf8", stdio: "pipe" }).trim();
  execFileSync("git", ["init", "--quiet", "--bare", "--initial-branch=main", join(root, "origin.git")], { env });
  execFileSync("git", ["init", "--quiet", "--bare", "--initial-branch=main", join(root, "mirror.git")], { env });
  execFileSync("git", ["clone", "--quiet", join(root, "origin.git"), join(root, "line")], { env, stdio: "pipe" });
  const line_ = at("line");
  const commit = async (git, dir, name) => {
    await writeFile(join(root, dir, `${name}.txt`), `${name}\n`);
    git("add", `${name}.txt`);
    git("commit", "--quiet", "-m", name);
    return git("rev-parse", "HEAD");
  };
  line_("checkout", "--quiet", "-b", "main");
  await commit(line_, "line", "base");
  line_("push", "--quiet", "origin", "main");
  execFileSync("git", ["clone", "--quiet", join(root, "origin.git"), join(root, "other")], { env, stdio: "pipe" });
  const other = at("other");
  const advance = async () => { await commit(other, "other", "remote-advance"); other("push", "--quiet", "origin", "main"); };
  // The block stops on its own, whatever the caller's shell options.
  const sync = (block, options = []) => spawnSync("sh", [...options, "-c", block], { cwd: join(root, "line"), env, encoding: "utf8" });
  return { root, line: line_, commit: name => commit(line_, "line", name), advance, sync };
}

test("the documented sync replays unprotected commits in order onto the advanced origin/main", async t => {
  const block = syncBlock(await read(".agents/skills/my-crm-implementation/SKILL.md"));
  const r = await arrangement(t);
  await r.commit("first");
  await r.commit("second");
  await r.advance();
  const result = r.sync(block);
  assert.equal(result.status, 0, result.stderr);
  const subjects = r.line("log", "--format=%s", "main").split("\n");
  assert.deepEqual(subjects, ["second", "first", "remote-advance", "base"], "linear, in the original order, on the fetched baseline");
  assert.equal(r.line("rev-list", "--merges", "--count", "main"), "0", "no merge commit");
  r.line("merge-base", "--is-ancestor", "origin/main", "main");
});

for (const [label, protect] of [
  ["a pushed release branch of origin", async r => r.line("push", "--quiet", "origin", "main:refs/heads/release/0.0.9")],
  ["a fetched tag", async r => { r.line("tag", "0.0.9"); r.line("push", "--quiet", "origin", "0.0.9"); r.line("tag", "-d", "0.0.9"); }],
  ["a second remote's branch", async r => { r.line("remote", "add", "mirror", join(r.root, "mirror.git")); r.line("push", "--quiet", "mirror", "main:refs/heads/held"); }],
]) {
  for (const options of [[], ["-e"]]) {
    test(`the documented sync stops before rebasing when ${label} holds a commit to replay (sh ${options.join(" ") || "without -e"})`, async t => {
      const block = syncBlock(await read(".agents/skills/my-crm-implementation/SKILL.md"));
      const r = await arrangement(t);
      await r.commit("held");
      await protect(r);
      await r.advance();
      const before = r.line("rev-parse", "main");
      const result = r.sync(block, options);
      assert.notEqual(result.status, 0, "the sync reports failure");
      assert.equal(r.line("rev-parse", "main"), before, "main is unchanged");
      assert.equal(r.line("rev-list", "--merges", "--count", "main"), "0");
      assert.equal(r.line("status", "--porcelain=v1"), "", "no replay in progress");
    });
  }
}

for (const advanced of [false, true]) {
  test(`the documented sync fails and stops before rebasing when the fetch fails (${advanced ? "stale" : "current"} origin/main)`, async t => {
    const block = syncBlock(await read(".agents/skills/my-crm-implementation/SKILL.md"));
    const r = await arrangement(t);
    await r.commit("local");
    if (advanced) { await r.advance(); r.line("fetch", "--quiet", "origin"); }
    await r.commit("after-fetch");
    r.line("remote", "set-url", "origin", join(r.root, "missing.git"));
    const before = r.line("rev-parse", "main");
    for (const options of [[], ["-e"]]) {
      const result = r.sync(block, options);
      assert.notEqual(result.status, 0, `the sync reports failure (sh ${options.join(" ") || "without -e"})`);
      assert.equal(r.line("rev-parse", "main"), before, "main is unchanged");
    }
  });
}
