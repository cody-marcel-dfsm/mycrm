import {spawnSync} from "node:child_process";
import {realpathSync} from "node:fs";
import {lstat, readFile, readdir} from "node:fs/promises";
import {fileURLToPath} from "node:url";
import path from "node:path";
import process from "node:process";

import {readJson, repositoryRoot} from "./release-utils.mjs";

const policyFile = path.join(repositoryRoot, "config/privacy-policy.json");
const ignoredDirectories = new Set([".git", "node_modules", "coverage", ".Trash"]);
const textExtensions = new Set([".cjs", ".js", ".json", ".jsonl", ".log", ".md", ".mjs", ".ndjson", ".toml", ".ts", ".tsx", ".txt", ".yaml", ".yml"]);
const emailPattern = /\b[A-Z0-9._%+-]+@([A-Z0-9.-]+\.[A-Z]{2,})\b/giu;
function decodedAuditContent(content) {
  // Inspect occurrences rather than parsing a whole document: native copied
  // logs contain multiple records, fragments and nested serialized payloads.
  // Every derived view is shorter than its producer, so nesting terminates
  // without silently skipping a record or imposing an encoding-depth escape.
  const views = [content], seen = new Set(views);
  const add = (value, producer) => {
    if (value.length < producer.length && !seen.has(value)) { seen.add(value); views.push(value); }
  };
  for (let index = 0; index < views.length; index++) {
    const view = views[index];
    const normalized = view.replace(/"(?:\\[\s\S]|[^"\\])*"/g, token => {
      try { const decoded = JSON.parse(token); add(decoded, view); return JSON.stringify(decoded); }
      catch { return token; }
    });
    add(normalized, view);
    add(view.replace(/\\u([0-9a-f]{4})/gi, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16))), view);
  }
  return views.join("\n");
}

// A Git checkout's own Vitr state at its root (installation, runs, receipts) is ignored local
// tooling, not source: the scan skips it, except files Git tracks there. A .vitr folder
// anywhere else, or at the root of a folder that is not its checkout's root, is scanned.
// Git is read through one runner, (root, args) => {status, stdout}; tests inject a fake.
export const realGit = (root, args) => spawnSync("git", ["-C", root, ...args], {encoding: "utf8"});

function localVitrState(root, runner) {
  const git = (...args) => runner(root, args);
  const top = git("rev-parse", "--show-toplevel");
  if (top.status !== 0 || realpathSync(top.stdout.trim()) !== realpathSync(root)) return {skip: null, tracked: []};
  const listed = git("ls-files", "-z", "--", ".vitr");
  if (listed.status !== 0) throw new Error("Cannot list tracked files under .vitr");
  return {skip: path.join(root, ".vitr"), tracked: listed.stdout.split("\0").filter(Boolean).map((name) => path.join(root, name))};
}

async function walk(directory, {includeDist, skip = null}, files = []) {
  for (const entry of await readdir(directory, {withFileTypes: true})) {
    if (ignoredDirectories.has(entry.name) || (!includeDist && entry.name === "dist")) continue;
    const absolute = path.join(directory, entry.name);
    if (absolute === skip) continue;
    const metadata = await lstat(absolute);
    if (metadata.isSymbolicLink()) throw new Error(`${path.relative(repositoryRoot, absolute)} is a symbolic link and cannot be privacy-audited`);
    if (entry.isDirectory()) await walk(absolute, {includeDist, skip}, files);
    else if (textExtensions.has(path.extname(entry.name))) files.push(absolute);
  }
  return files;
}

async function externalDenylist(environmentName) {
  const configured = process.env[environmentName];
  if (!configured) return [];
  const absolute = path.resolve(configured);
  const relative = path.relative(repositoryRoot, absolute);
  if (relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== "..")) {
    throw new Error(`${environmentName} must resolve outside the MyCRM repository`);
  }
  const content = await readFile(absolute, "utf8");
  return content.split(/\r?\n/u).map((value) => value.trim()).filter((value) => value && !value.startsWith("#"));
}

export async function checkPrivacy({root = repositoryRoot, includeDist = false, denylistValues, git = realGit} = {}) {
  const policy = await readJson(policyFile);
  const allowedDomains = new Set(policy.allowed_email_domains.map((value) => value.toLowerCase()));
  const patterns = policy.forbidden_value_patterns.map(({id, pattern}) => ({id, regex: new RegExp(pattern, "gu")}));
  const evidencePatterns = policy.forbidden_evidence_patterns.map(({id, pattern}) => ({id, regex: new RegExp(pattern, "gu")}));
  const denylist = denylistValues ?? await externalDenylist(policy.external_denylist_environment);
  const failures = [];
  const state = localVitrState(root, git);
  const files = await walk(root, {includeDist, skip: state.skip});
  for (const file of state.tracked) {
    if ((await lstat(file)).isSymbolicLink()) throw new Error(`${path.relative(repositoryRoot, file)} is a symbolic link and cannot be privacy-audited`);
    if (textExtensions.has(path.extname(file))) files.push(file);
  }
  for (const file of files) {
    const content = await readFile(file, "utf8");
    const relative = path.relative(root, file);
    const audited = decodedAuditContent(content);
    for (const match of audited.matchAll(emailPattern)) {
      if (!allowedDomains.has(match[1].toLowerCase())) failures.push(`${relative} contains a non-synthetic email address`);
    }
    for (const {id, regex} of patterns) {
      regex.lastIndex = 0;
      if (regex.test(audited)) failures.push(`${relative} contains forbidden identity pattern ${id}`);
    }
    if (relative.startsWith(`Vault${path.sep}evidence${path.sep}`) || relative.startsWith(`Vault${path.sep}reviews${path.sep}`)) {
      for (const {id, regex} of evidencePatterns) {
        regex.lastIndex = 0;
        if (regex.test(audited)) failures.push(`${relative} contains forbidden evidence identity pattern ${id}`);
      }
    }
    const folded = audited.toLocaleLowerCase("en-US");
    for (const value of denylist) {
      if (folded.includes(value.toLocaleLowerCase("en-US"))) failures.push(`${relative} contains an externally denied customer identifier`);
    }
  }
  if (failures.length) throw new Error([...new Set(failures)].join("\n"));
  return {files_scanned: files.length, external_denylist_entries: denylist.length};
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  checkPrivacy({includeDist: process.argv.includes("--include-dist")}).then(({files_scanned, external_denylist_entries}) => {
    console.log(`MYCRM_PRIVACY_CHECK=APPROVED files=${files_scanned} external_denylist_entries=${external_denylist_entries}`);
  }).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
