// The privacy check grants no allowance for reviewer metadata: every identity value it finds
// in decoded, duplicate-key, streamed or public text fails, and only the ignored local .vitr
// tooling state is outside its scan.
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {mkdir, readFile, rm, writeFile} from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import {checkBoundary} from "../scripts/check-boundary.mjs";
import {checkPrivacy} from "../scripts/check-privacy.mjs";
import {stateWorkspace} from "./helpers/fake-git.mjs";

// An in-process fake of the two Git reads both scans make: `checkout` is the one checkout's root
// (or null outside any checkout) and `tracked` the files Git tracks there. Unknown commands fail.
// No repository is created (owner direction, Cody, 2026-12-10).
function fakeGit() {
  const state = {checkout: null, tracked: new Set(), calls: []};
  state.git = (root, args) => {
    state.calls.push(args);
    const inside = state.checkout && (root === state.checkout || root.startsWith(state.checkout + path.sep));
    if (args.join(" ") === "rev-parse --show-toplevel") return inside ? {status: 0, stdout: state.checkout + "\n"} : {status: 128, stdout: ""};
    if (args.join(" ") === "ls-files -z -- .vitr") {
      if (!inside) return {status: 128, stdout: ""};
      const prefix = path.relative(state.checkout, root);
      const listed = [...state.tracked].filter((name) => name.startsWith(prefix ? `${prefix}/.vitr/` : ".vitr/")).map((name) => prefix ? name.slice(prefix.length + 1) : name);
      return {status: 0, stdout: listed.map((name) => name + "\0").join("")};
    }
    throw new Error(`unexpected git ${args.join(" ")}`);
  };
  return state;
}

async function fixture(t) {
  // Its identity-shaped values stay out of the privacy scan other test files run on this checkout.
  const root = await stateWorkspace(t, "privacy-native-provenance");
  await mkdir(path.join(root, "Vault/tmp"), {recursive: true});
  const write = async (name, value) => { const filename = path.join(root, name); await mkdir(path.dirname(filename), {recursive: true}); await writeFile(filename, typeof value === "string" ? value : JSON.stringify(value)); return filename; };
  const fake = fakeGit();
  const check = (denylistValues = []) => checkPrivacy({root, denylistValues, git: fake.git});
  return {root, write, check, fake};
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
  f.fake.checkout = f.root;
  // Vitr's run records, receipts and installation at the checkout root carry generated identifiers.
  await f.write(".vitr/runs/20261129T000000Z-abcdef/run.json", {run: identity});
  await f.write(".vitr/venv/lib/site.json", {id: identity});
  assert.equal((await f.check()).files_scanned, 0);
  // A file Git tracks under the root .vitr is source and is scanned.
  await f.write(".vitr/tracked.json", {id: identity});
  f.fake.tracked.add(".vitr/tracked.json");
  await assert.rejects(f.check(), /uuid-value/, "tracked root .vitr file");
  f.fake.tracked.delete(".vitr/tracked.json");
  await rm(path.join(f.root, ".vitr/tracked.json"));
  assert.equal((await f.check()).files_scanned, 0);
  // A folder that is not its checkout's root scans its .vitr like any other.
  await f.write("nested/.vitr/run.json", {run: identity});
  await assert.rejects(checkPrivacy({root: path.join(f.root, "nested"), denylistValues: [], git: f.fake.git}), /uuid-value/);
  await rm(path.join(f.root, "nested"), {recursive: true});
  for (const name of ["src/.vitr/receipts/r.json", "plugins/my-crm/.vitr/run.json", "tools/nested/.vitr/receipts/r.json", "dist/my-crm/.vitr/run.json",
    "src/client.json", "tools/vitr-reviewer.md", "specs/change.json", "dist/my-crm/release-manifest.json", "vitr.toml"]) {
    const filename = await f.write(name, `identity ${identity}\n`);
    await assert.rejects(checkPrivacy({root: f.root, includeDist: true, denylistValues: [], git: f.fake.git}), /uuid-value/, name);
    await rm(filename);
  }
  // A package (no .git) scans its .vitr folder like any other.
  const release = path.join(f.root, "dist/my-crm");
  await f.write("dist/my-crm/.vitr/run.json", {run: identity});
  await assert.rejects(checkPrivacy({root: release, includeDist: true, denylistValues: [], git: f.fake.git}), /uuid-value/);
  assert.ok(f.fake.calls.every((args) => ["rev-parse", "ls-files"].includes(args[0])), "only Git reads");
});

test("only a checkout's own root .vitr state is outside the repository-boundary scan", async t => {
  const f = await fixture(t);
  f.fake.checkout = f.root;
  const boundary = (root = f.root) => checkBoundary({root, git: f.fake.git});
  const sibling = JSON.stringify({dependency: ["file", "../sibling"].join(":")});
  await f.write(".vitr/venv/package.json", sibling);
  assert.deepEqual(await boundary(), []);
  await f.write(".vitr/tracked.json", sibling);
  f.fake.tracked.add(".vitr/tracked.json");
  assert.match((await boundary()).join("\n"), /\.vitr\/tracked\.json matches repository-boundary pattern/, "a tracked root .vitr file is scanned");
  f.fake.tracked.delete(".vitr/tracked.json");
  await rm(path.join(f.root, ".vitr/tracked.json"));
  assert.deepEqual(await boundary(), []);
  for (const name of ["src/.vitr/package.json", "plugins/my-crm/.vitr/package.json", "src/package.json"]) {
    const filename = await f.write(name, sibling);
    assert.match((await boundary()).join("\n"), /repository-boundary pattern/, name);
    await rm(filename);
  }
  // Outside any checkout the root .vitr folder is scanned like any other.
  f.fake.checkout = null;
  assert.match((await boundary()).join("\n"), /\.vitr\/venv\/package\.json matches repository-boundary pattern/);
  assert.ok(f.fake.calls.every((args) => ["rev-parse", "ls-files"].includes(args[0])), "only Git reads");
});
