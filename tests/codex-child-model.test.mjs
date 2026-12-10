import assert from "node:assert/strict";
import {mkdtemp, mkdir, writeFile, rm} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {CHILD_MODEL, CHILD_REASONING_EFFORT, selectedModel, selectedSettings} from "../scripts/codex-child-model.mjs";

const EXPECTED = {model: "gpt-6-luna", reasoning_effort: "none"};

async function withEnvironment(values, run) {
  const keys = ["CODEX_HOME", "CODEX_THREAD_ID", "CODEX_SELECTED_MODEL", "CODEX_SELECTED_REASONING_EFFORT"];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  Object.assign(process.env, values);
  try { await run(); }
  finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
}

test("the child model is named explicitly as gpt-6-luna at reasoning effort none", async () => {
  assert.equal(CHILD_MODEL, "gpt-6-luna");
  assert.equal(CHILD_REASONING_EFFORT, "none");
  await withEnvironment({}, async () => {
    assert.deepEqual(await selectedSettings(), EXPECTED);
    assert.equal(await selectedModel(), "gpt-6-luna");
  });
});

test("an active Codex task's model and effort never change the child settings", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "codex-settings-"));
  try {
    const sessions = path.join(home, "sessions", "2026", "12", "10");
    await mkdir(sessions, {recursive: true});
    await writeFile(path.join(sessions, "rollout-task-123.jsonl"), `${JSON.stringify({type: "turn_context", payload: {model: "gpt-6-sol", effort: "high"}})}\n`);
    await withEnvironment({CODEX_HOME: home, CODEX_THREAD_ID: "task-123"}, async () => assert.deepEqual(await selectedSettings(), EXPECTED));
  } finally { await rm(home, {recursive: true, force: true}); }
});

test("inherited environment hints never change the child settings", async () => {
  await withEnvironment({CODEX_SELECTED_MODEL: "gpt-6-astra", CODEX_SELECTED_REASONING_EFFORT: "high"}, async () => assert.deepEqual(await selectedSettings(), EXPECTED));
  await withEnvironment({CODEX_THREAD_ID: "ephemeral", CODEX_SELECTED_MODEL: "gpt-6-sol", CODEX_SELECTED_REASONING_EFFORT: ""}, async () => assert.deepEqual(await selectedSettings(), EXPECTED));
});

test("configured ~/.codex/config.toml model and effort never change the child settings", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "codex-settings-"));
  try {
    await writeFile(path.join(home, "config.toml"), 'model = "gpt-6.1-sol"\nmodel_reasoning_effort = "xhigh"\n');
    await withEnvironment({CODEX_HOME: home}, async () => assert.deepEqual(await selectedSettings(), EXPECTED));
  } finally { await rm(home, {recursive: true, force: true}); }
});

test("the child settings work with no Codex task, hint or configuration at all", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "codex-settings-"));
  try {
    await withEnvironment({CODEX_HOME: home, CODEX_THREAD_ID: "missing-task"}, async () => assert.deepEqual(await selectedSettings(), EXPECTED));
  } finally { await rm(home, {recursive: true, force: true}); }
});
