// The privacy check grants no allowance for reviewer metadata: every identity value it finds
// in decoded, duplicate-key, streamed or public text fails, and only the ignored local .vitr
// tooling state is outside its scan.
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {mkdir, mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {execFileSync, spawnSync} from "node:child_process";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {checkPrivacy} from "../scripts/check-privacy.mjs";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "my-crm-privacy-"));
  t.after(() => rm(root, {recursive: true, force: true}));
  await mkdir(path.join(root, "Vault/tmp"), {recursive: true});
  const write = async (name, value) => { const filename = path.join(root, name); await mkdir(path.dirname(filename), {recursive: true}); await writeFile(filename, typeof value === "string" ? value : JSON.stringify(value)); return filename; };
  const check = (denylistValues = []) => checkPrivacy({root, denylistValues});
  const git = (...args) => execFileSync("git", ["-C", root, ...args], {encoding: "utf8", stdio: "pipe"});
  return {root, write, check, git};
}

test("reviewer run and series identities receive no allowance in private or public files", async t => {
  const f = await fixture(t), run = randomUUID(), series = randomUUID();
  // Old reviewer metadata beside the documents grants nothing.
  await f.write(`.git/reviewer/runs/${run}/outcome.json`, {kind: "proposal", reviewer_invoked: true, outcome: "APPROVED"});
  await f.write(`.git/reviewer/series/${"1".repeat(40)}.json`, {series_id: series, rounds: [{round: 1}]});
  await f.check();
  for (const [name, value] of [
    ["Vault/tmp/completion.json", {schema: "my-crm.shipment-completion/v1", reviewer: {series_id: series}}],
    ["Vault/tmp/custody.json", {schema: "my-crm.proposal-evidence-custody/v1", files: [{original: path.join(f.root, ".git/reviewer/runs", run, "process.json")}]}],
    ["Vault/tmp/native-continuation.json", {invocation: {id: run, kind: "proposal"}, series: {id: series}}],
    ["Vault/tmp/diagnostic.json", {kind: "mycrm-current-checkpoint-authority-drift-diagnosis-v1", original_native_review: {invocation: run}}],
    ["public.json", {schema: "my-crm.shipment-completion/v1", reviewer: {series_id: series}}],
  ]) {
    const filename = await f.write(name, value), original = await readFile(filename);
    await assert.rejects(f.check(), /uuid-value/, name);
    assert.deepEqual(await readFile(filename), original, `${name} is left byte-for-byte intact`);
    await rm(filename);
  }
  await f.check();
});

test("raw, mixed-case and escaped UUIDs survive duplicate-key JSON representations", async t => {
  const f = await fixture(t), unverified = randomUUID();
  const cases = [
    `{"customer_id":"${unverified}","customer_id":"synthetic"}`,
    `{"customer_id":"${unverified.replaceAll("-", "\\u002d")}","customer_id":"synthetic"}`,
    `{"series_id":"${unverified}","series_id":"synthetic"}`,
    `{"summary":"unverified ${unverified.toUpperCase()}"}`,
    `{"summary":"unverified ${unverified.replace(/[a-f]/g, (letter, index) => index % 2 ? letter.toUpperCase() : letter)}"}`,
  ];
  for (const content of cases) {
    const filename = await f.write("Vault/tmp/duplicates.json", content);
    await assert.rejects(f.check(), /uuid-value/, content);
    assert.equal(await readFile(filename, "utf8"), content);
  }
});

test("copied log formats preserve every escaped identity occurrence across records and fragments", async t => {
  const f = await fixture(t), unknown = randomUUID(), escaped = unknown.replaceAll("-", "\\u002d");
  const records = [
    `{"safe":true}\n{"customer_id":"${escaped}"}\n`,
    `{"safe":true}\n{"customer_id":"${escaped}","customer_id":"synthetic"}\n`,
    `native prefix\n{"customer_id":"${escaped}"`,
    JSON.stringify({payload: JSON.stringify({customer_id: unknown}).replaceAll("-", "\\u002d")}),
    `unframed diagnostic ${escaped}`,
  ];
  for (const name of ["multiple.json", "native.stdout.log", "native.stderr.log", "events.ndjson", "events.jsonl", "public.log"]) {
    for (const text of records) {
      const filename = await f.write(`Vault/tmp/${name}`, text);
      await assert.rejects(f.check(), /uuid-value/, name);
      assert.equal(await readFile(filename, "utf8"), text);
      await rm(filename);
    }
  }
  await f.write("Vault/tmp/synthetic.stdout.log", '{"safe":"first"}\n{"safe":"second"}\nmalformed but identity-free text');
  await f.check();
});

test("decoded keys, handles, emails and denylist values keep privacy rejection in streamed text", async t => {
  const f = await fixture(t);
  const email = ["synthetic", ["reserved", "invalid"].join(".")].join(String.fromCharCode(64));
  const cases = [
    ["Vault/reviews/escaped.stdout.log", '{"safe":true}\n{"\\u0075ser_id":"synthetic"}', /identity-bearing-evidence-field/, []],
    ["Vault/tmp/handle.stderr.log", JSON.stringify({safe: true}) + '\n{"value":"bos\\u005fctx\\u005fv2_' + "a".repeat(64) + '"}', /bos-context-handle-value/, []],
    ["Vault/tmp/email.ndjson", '{"safe":true}\n' + JSON.stringify({value: email}).replace(String.fromCharCode(64), "\\u0040"), /non-synthetic email address/, []],
    ["Vault/tmp/denylist.jsonl", '{"safe":true}\n{"value":"synthetic\\u002ddenied\\u002dcustomer"}', /externally denied/, ["synthetic-denied-customer"]],
    ["public.json", {customer_id: randomUUID(), marker: "synthetic-denied-customer"}, /uuid-value[\s\S]*externally denied/, ["synthetic-denied-customer"]],
  ];
  for (const [name, text, expected, denylistValues] of cases) {
    const filename = await f.write(name, text);
    await assert.rejects(f.check(denylistValues), expected);
    await rm(filename);
  }
});

test("only a checkout's own root .vitr state is outside the privacy scan", async t => {
  const f = await fixture(t), identity = randomUUID();
  f.git("init", "--quiet");
  // Vitr's run records, receipts and installation at the checkout root carry generated identifiers.
  await f.write(".vitr/runs/20261129T000000Z-abcdef/run.json", {run: identity});
  await f.write(".vitr/venv/lib/site.json", {id: identity});
  assert.equal((await f.check()).files_scanned, 0);
  // A file Git tracks under the root .vitr is source and is scanned.
  await f.write(".vitr/tracked.json", {id: identity});
  f.git("add", "-f", ".vitr/tracked.json");
  await assert.rejects(f.check(), /uuid-value/, "tracked root .vitr file");
  f.git("rm", "-q", "--cached", ".vitr/tracked.json");
  await rm(path.join(f.root, ".vitr/tracked.json"));
  assert.equal((await f.check()).files_scanned, 0);
  // A folder that is not its checkout's root scans its .vitr like any other.
  await f.write("nested/.vitr/run.json", {run: identity});
  await assert.rejects(checkPrivacy({root: path.join(f.root, "nested"), denylistValues: []}), /uuid-value/);
  await rm(path.join(f.root, "nested"), {recursive: true});
  for (const name of ["src/.vitr/receipts/r.json", "plugins/my-crm/.vitr/run.json", "tools/nested/.vitr/receipts/r.json", "dist/my-crm/.vitr/run.json",
    "src/client.json", "tools/vitr-reviewer.md", "specs/change.json", "dist/my-crm/release-manifest.json", "vitr.toml"]) {
    const filename = await f.write(name, `identity ${identity}\n`);
    await assert.rejects(checkPrivacy({root: f.root, includeDist: true, denylistValues: []}), /uuid-value/, name);
    await rm(filename);
  }
  // A package (no .git) scans its .vitr folder like any other.
  const release = path.join(f.root, "dist/my-crm");
  await f.write("dist/my-crm/.vitr/run.json", {run: identity});
  await assert.rejects(checkPrivacy({root: release, includeDist: true, denylistValues: []}), /uuid-value/);
});

test("only a checkout's own root .vitr state is outside the repository-boundary scan", async t => {
  const f = await fixture(t);
  f.git("init", "--quiet");
  await f.write("scripts/check-boundary.mjs", await readFile(new URL("../scripts/check-boundary.mjs", import.meta.url), "utf8"));
  const boundary = () => spawnSync(process.execPath, [path.join(f.root, "scripts/check-boundary.mjs")], {encoding: "utf8"});
  const sibling = JSON.stringify({dependency: ["file", "../sibling"].join(":")});
  await f.write(".vitr/venv/package.json", sibling);
  assert.equal(boundary().status, 0, boundary().stderr);
  await f.write(".vitr/tracked.json", sibling);
  f.git("add", "-f", ".vitr/tracked.json");
  assert.equal(boundary().status, 1, "a tracked root .vitr file is scanned");
  f.git("rm", "-q", "--cached", ".vitr/tracked.json");
  await rm(path.join(f.root, ".vitr/tracked.json"));
  assert.equal(boundary().status, 0);
  for (const name of ["src/.vitr/package.json", "plugins/my-crm/.vitr/package.json", "src/package.json"]) {
    const filename = await f.write(name, sibling);
    const result = boundary();
    assert.equal(result.status, 1, name);
    assert.match(result.stderr, /repository-boundary pattern/, name);
    await rm(filename);
  }
});
