// The node-complete runner Vitr uses for My CRM's tests: a target passes only when it ran at
// least one test and every test passed.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readlink, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ensureVitr, vitrPython } from "./helpers/vitr-fixture.mjs";

// Called from inside this node --test run, so NODE_TEST_CONTEXT is set: the runner must clear it.
const python = (program, ...args) => execFileSync(vitrPython, ["-I", "-c", program, ...args], { encoding: "utf8" });
const judge = cases => JSON.parse(python("import json,sys\nfrom mycrm_vitr_node_runner import judge\n" +
  "print(json.dumps([judge(c[0], c[1], c[2])[0] for c in json.loads(sys.argv[1])]))", JSON.stringify(cases)));
const OK = "# tests 1\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n";

const SUITES = {
  passing: ["import test from 'node:test';test('a',()=>{});test('b',()=>{});\n", true],
  nested: ["import {describe,it} from 'node:test';describe('s',()=>{it('a',()=>{});describe('t',()=>{it('b',()=>{});});});\n", true],
  failing: ["import test from 'node:test';test('a',()=>{throw new Error('no');});\n", false],
  nestedFailing: ["import {describe,it} from 'node:test';describe('s',()=>{it('a',()=>{});it('b',()=>{throw new Error('no');});});\n", false],
  skipped: ["import test from 'node:test';test('a',{skip:true},()=>{});test('b',()=>{});\n", false],
  todo: ["import test from 'node:test';test('a',{todo:true},()=>{});\n", false],
  nestedSkipped: ["import {describe,it} from 'node:test';describe('s',()=>{it('a',()=>{});it.skip('b',()=>{});});\n", false],
  cancelled: ["import test from 'node:test';test('a',{timeout:1},()=>new Promise(()=>{}));\n", false],
  empty: ["// declares no tests\n", false],
  crashing: ["throw new Error('cannot load');\n", false],
};

test("node-complete passes a real node --test run only when at least one test ran and every test passed", async t => {
  ensureVitr();
  assert.ok(process.env.NODE_TEST_CONTEXT, "this test runs beneath a parent node --test process");
  // CI runs this file on Node 20 as well as the current runtime; the runner uses the same node.
  t.diagnostic(`node ${process.version}`);
  const root = await mkdtemp(join(tmpdir(), "mycrm-vitr-runner-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "tests"));
  for (const [name, [body]] of Object.entries(SUITES)) await writeFile(join(root, "tests", `${name}.test.mjs`), body);
  const targets = [...Object.keys(SUITES).map(name => `tests/${name}.test.mjs`), "tests/missing.test.mjs"];
  const outcomes = JSON.parse(python("import json,sys\nfrom types import SimpleNamespace\nfrom mycrm_vitr_node_runner import node_complete\n" +
    "print(json.dumps({t: node_complete(SimpleNamespace(root=sys.argv[1]), t) for t in json.loads(sys.argv[2])}))",
  root, JSON.stringify(targets)));
  for (const [name, [, passes]] of Object.entries(SUITES)) {
    const outcome = outcomes[`tests/${name}.test.mjs`];
    assert.equal(outcome.outcome, passes ? "passed" : "failed", `${name}: ${JSON.stringify(outcome.problems)}\n${outcome.output}`);
    if (!passes) assert.ok(outcome.problems.length, name);
    for (const key of ["exit", "counts", "problems", "output"]) assert.ok(key in outcome, `${name} reports ${key}`);
    assert.ok(outcome.output.length <= 4000, `${name} output is bounded`);
  }
  assert.deepEqual(outcomes["tests/passing.test.mjs"].counts, { tests: 2, pass: 2, fail: 0, cancelled: 0, skipped: 0, todo: 0 });
  assert.match(outcomes["tests/empty.test.mjs"].problems.join(), /no tests ran/);
  assert.match(outcomes["tests/skipped.test.mjs"].problems.join(), /1 skipped/);
  assert.match(outcomes["tests/todo.test.mjs"].problems.join(), /1 todo/);
  assert.equal(outcomes["tests/missing.test.mjs"].outcome, "failed");
});

test("node-complete fails malformed, repeated, contradictory and unsuccessful summaries", () => {
  ensureVitr();
  assert.deepEqual(judge([
    [0, "# tests 1\n# pass 1\n", "t.mjs"],
    [1, OK, "t.mjs"],
    [0, OK.replace("cancelled 0", "cancelled 1"), "t.mjs"],
    [0, "# tests 1\n# pass 0\n# fail 1\n" + OK, "t.mjs"],
    [0, OK + "# fail nope\n", "t.mjs"],
    [0, OK + "# fail -1\n", "t.mjs"],
    [0, OK.replace("# todo 0", "# todo 01"), "t.mjs"],
    [0, OK.replace("# pass 1", "# pass 2"), "t.mjs"],
    [0, OK.replace("# tests 1", "# tests 0").replace("# pass 1", "# pass 0"), "t.mjs"],
    [0, OK, "t.mjs"],
  ]), ["failed", "failed", "failed", "failed", "failed", "failed", "failed", "failed", "failed", "passed"]);
});

test("node-complete reads Node 20's per-file wrapper results", () => {
  ensureVitr();
  const summary = "# tests 2\n# pass 2\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n";
  const run = "# Subtest: tests/a.test.mjs\n    # Subtest: a\n    ok 1 - a\nok 1 - tests/a.test.mjs\n1..1\n" + summary;
  const empty = "# Subtest: tests/a.test.mjs\nok 1 - tests/a.test.mjs\n1..1\n" + summary;
  // Node 20 may name the wrapper by the file's absolute path.
  const absolute = "# Subtest: /work/line/tests/a.test.mjs\nok 1 - /work/line/tests/a.test.mjs\n  ---\n  duration_ms: 1\n  ...\n1..1\n" + summary;
  const absoluteRun = "# Subtest: /work/line/tests/a.test.mjs\n    # Subtest: a\n    ok 1 - a\nok 1 - /work/line/tests/a.test.mjs\n1..1\n" + summary;
  const other = "# Subtest: /work/line/tests/other-a.test.mjs.bak\nok 1 - /work/line/tests/other-a.test.mjs.bak\n1..1\n" + summary;
  assert.deepEqual(judge([[0, run, "tests/a.test.mjs"], [0, empty, "tests/a.test.mjs"], [0, absolute, "tests/a.test.mjs"],
    [0, absoluteRun, "tests/a.test.mjs"], [0, other, "tests/a.test.mjs"]]), ["passed", "failed", "failed", "passed", "passed"]);
});

test("node-complete links a candidate copy without an installation to the runner's own, and keeps an existing one", async t => {
  ensureVitr();
  const root = await mkdtemp(join(tmpdir(), "mycrm-vitr-candidate-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const prefix = python("import sys\nprint(sys.prefix)").trim();
  python("import sys\nfrom mycrm_vitr_node_runner import link_installation\nlink_installation(sys.argv[1])", root);
  assert.equal(await readlink(join(root, ".vitr/venv")), prefix);
  const own = await mkdtemp(join(tmpdir(), "mycrm-vitr-own-"));
  t.after(() => rm(own, { recursive: true, force: true }));
  await mkdir(join(own, ".vitr/venv"), { recursive: true });
  python("import sys\nfrom mycrm_vitr_node_runner import link_installation\nlink_installation(sys.argv[1])", own);
  await assert.rejects(readlink(join(own, ".vitr/venv")), { code: "EINVAL" }, "an existing installation is kept");
});
