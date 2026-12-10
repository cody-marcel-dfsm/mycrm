// Owner direction, Cody, 2026-11-30 and 2026-12-02: "There should never be a need to merge code."
// Canonical main syncs by a guarded linear replay of its unprotected commits onto the fetched
// origin/main. The instructions say so in every copy, and the documented sync block itself
// replays in order, or stops before rebasing when a commit to replay is already protected.
// The block runs against a recording fake Git runner with scripted results: no repository is
// created (owner direction, Cody, 2026-12-10: "we don't have throw away repositories").
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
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

// A small interpreter for exactly the shell the sync block uses: statements of `&&` chains whose
// commands are `git ...` or `test "$(git ...)" = "$(git ...)"`, with `#` comments. Anything
// else fails the test, so the block cannot grow a construct this check does not understand.
function words(text) {
  const out = [];
  let at = 0;
  while (at < text.length) {
    if (/\s/.test(text[at])) { at++; continue; }
    if (text[at] === '"') {
      const end = text.indexOf('"', at + 1);
      assert.ok(end > at, `unterminated quote in ${text}`);
      out.push({ quoted: text.slice(at + 1, end) });
      at = end + 1;
      continue;
    }
    let end = at;
    while (end < text.length && !/\s/.test(text[end])) end++;
    const word = text.slice(at, end);
    assert.doesNotMatch(word, /[;|<>`$()]/, `unsupported shell syntax: ${word}`);
    out.push({ word });
    at = end;
  }
  return out;
}

function gitWords(text) {
  const list = words(text).map(item => { assert.ok("word" in item, `unexpected quoting in ${text}`); return item.word; });
  assert.equal(list[0], "git", `only git commands run: ${text}`);
  return list.slice(1).join(" ");
}

function parse(block) {
  const statements = [];
  let current = [];
  for (const raw of block.split("\n")) {
    const text = raw.replace(/\s+#.*$/, "").trim();
    if (!text) continue;
    const continued = text.endsWith("&&");
    const body = continued ? text.slice(0, -2).trim() : text;
    assert.doesNotMatch(body, /&&|\|\||;/, `one command per line: ${body}`);
    if (body.startsWith("test ")) {
      const match = /^test "\$\((git [^)]*)\)" = "\$\((git [^)]*)\)"$/.exec(body);
      assert.ok(match, `the test line compares two git outputs: ${body}`);
      current.push({ test: [gitWords(match[1]), gitWords(match[2])] });
    } else {
      current.push({ git: gitWords(body) });
    }
    if (!continued) { statements.push(current); current = []; }
  }
  assert.deepEqual(current, [], "the block ends with a complete statement");
  return statements;
}

// Runs the parsed block with `results` (git argument string -> {status, stdout}); every call is
// recorded. `errexit` models sh -e: a failing statement whose failure is its last command exits.
function execute(statements, results, { errexit = false } = {}) {
  const calls = [];
  const git = args => {
    calls.push(args);
    assert.ok(args in results, `the block ran an unscripted command: git ${args}`);
    return { status: 0, stdout: "", ...results[args] };
  };
  let status = 0;
  for (const statement of statements) {
    status = 0;
    let failedAt = -1;
    for (const [index, command] of statement.entries()) {
      if (command.git) status = git(command.git).status;
      else {
        const [left, right] = command.test.map(git);
        status = left.stdout.trim() === right.stdout.trim() ? 0 : 1;
      }
      if (status !== 0) { failedAt = index; break; }
    }
    if (errexit && status !== 0 && failedAt === statement.length - 1) break;
  }
  return { status, calls };
}

const STATUS = "status --porcelain=v1 --untracked-files=all";
const FETCH = "fetch --all --tags";
const RANGE = "rev-list origin/main..main";
const UNPROTECTED = "rev-list main --not --remotes --tags";
const REBASE = "rebase origin/main";
const BASE = "rev-parse origin/main";
const ANCESTRY = "merge-base --is-ancestor origin/main HEAD";
const LOCAL = "b".repeat(40) + "\n" + "a".repeat(40) + "\n";
const ORIGIN = "c".repeat(40) + "\n";
const ok = (stdout = "") => ({ status: 0, stdout });
const failed = { status: 1, stdout: "" };
// The scripted results of a sync whose two local commits are unprotected and replay cleanly.
const clean = () => ({ [STATUS]: ok(), [FETCH]: ok(), [RANGE]: ok(LOCAL), [UNPROTECTED]: ok(LOCAL), [REBASE]: ok(),
  [BASE]: ok(ORIGIN), [ANCESTRY]: ok() });
const block = async () => parse(syncBlock(await read(".agents/skills/my-crm-implementation/SKILL.md")));

test("the documented sync runs status, fetch, the protection check, the replay, the base record and the ancestry check in order", async () => {
  const statements = await block();
  assert.equal(statements.length, 2, "the status listing, then one && chain");
  assert.deepEqual(statements[0], [{ git: STATUS }]);
  assert.deepEqual(statements[1], [{ git: FETCH }, { test: [RANGE, UNPROTECTED] }, { git: REBASE }, { git: BASE }, { git: ANCESTRY }]);
  for (const errexit of [false, true]) {
    const result = execute(statements, clean(), { errexit });
    assert.equal(result.status, 0);
    assert.deepEqual(result.calls, [STATUS, FETCH, RANGE, UNPROTECTED, REBASE, BASE, ANCESTRY]);
  }
});

for (const [label, unprotected] of [
  ["a pushed release branch of origin", ""],
  ["a fetched tag", "b".repeat(40) + "\n"],
  ["a second remote's branch", "a".repeat(40) + "\n"],
]) {
  for (const errexit of [false, true]) {
    test(`the documented sync stops before rebasing when ${label} holds a commit to replay (sh ${errexit ? "-e" : "without -e"})`, async () => {
      // Protected commits drop out of `main --not --remotes --tags`, so the two lists differ.
      const results = { ...clean(), [UNPROTECTED]: ok(unprotected) };
      const result = execute(await block(), results, { errexit });
      assert.notEqual(result.status, 0, "the sync reports failure");
      assert.deepEqual(result.calls, [STATUS, FETCH, RANGE, UNPROTECTED], "no replay, base record or ancestry check after the guard");
    });
  }
}

for (const [label, failure, ran] of [
  ["the fetch fails", FETCH, [STATUS, FETCH]],
  ["the replay stops on a conflict", REBASE, [STATUS, FETCH, RANGE, UNPROTECTED, REBASE]],
  ["the base cannot be recorded", BASE, [STATUS, FETCH, RANGE, UNPROTECTED, REBASE, BASE]],
  ["origin/main is not an ancestor of HEAD", ANCESTRY, [STATUS, FETCH, RANGE, UNPROTECTED, REBASE, BASE, ANCESTRY]],
]) {
  for (const errexit of [false, true]) {
    test(`the documented sync fails at its first failure when ${label} (sh ${errexit ? "-e" : "without -e"})`, async () => {
      const result = execute(await block(), { ...clean(), [failure]: failed }, { errexit });
      assert.notEqual(result.status, 0, "the first failure is the sync's exit status");
      assert.deepEqual(result.calls, ran, "nothing after the failure runs");
    });
  }
}

test("the interpreter refuses shell it does not model", () => {
  for (const text of ["git fetch; git rebase origin/main\n", "git fetch || true\n", "rm -rf x\n", 'test "$(git a)" != "$(git b)"\n',
    "git fetch &&\n"]) {
    assert.throws(() => parse(text), assert.AssertionError, text);
  }
});
