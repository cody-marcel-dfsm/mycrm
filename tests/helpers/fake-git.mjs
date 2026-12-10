// Builds the in-memory repository tests/helpers/fake_git.py serves to tools/release.py, and runs
// the release tool against it. Commits are plain objects with deterministic ids; nothing here
// creates a Git repository or runs git. Working files live under this checkout's Git-ignored
// Vault/tmp/<workflow>/ as .json files only, removed when the test ends.
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
export const line = fileURLToPath(new URL("../../", import.meta.url)).replace(/\/$/, "");
const HARNESS = join(line, "tests/helpers/fake_git.py");
const NON_CODE = ["README.md", "LICENSE", "NOTICE"];

// A fresh folder under Vault/tmp/<workflow>/, removed after the test.
export async function workspace(t, workflow) {
  const dir = join(line, "Vault/tmp", workflow, randomBytes(8).toString("hex"));
  await mkdir(dir, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// A fresh folder for working files that hold identity-shaped values, symbolic links or Vitr state,
// which the privacy scan of this checkout must never meet while other test files run it: the
// checkout's own root .vitr/tmp/<workflow>/, Git-ignored local tooling state that scan skips.
export async function stateWorkspace(t, workflow) {
  const dir = join(line, ".vitr/tmp", workflow, randomBytes(8).toString("hex"));
  await mkdir(dir, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

export class FakeRepository {
  constructor(workdir) {
    this.workdir = workdir;
    this.commits = {};
    this.refs = {};
    this.head = "refs/heads/main";
    this.worktree = {};
    this.untracked = [];
    this.config = {};
    this.remote = { refs: {} };
    this.fetchFails = false;
    this.race = null;
    this.checks = [];
    this.calls = [];
    this.counter = 0;
  }

  write(path, content) { this.worktree[path] = content; }
  remove(path) { delete this.worktree[path]; }

  resolve(name) {
    if (name === "HEAD") return this.head.startsWith("refs/") ? this.refs[this.head] ?? null : this.head;
    for (const candidate of [name, `refs/heads/${name}`]) if (candidate in this.refs) return this.refs[candidate];
    return name in this.commits ? name : null;
  }

  // A commit of the working tree on HEAD (a branch advances; a detached HEAD moves).
  commit(message, { parents } = {}) {
    const head = this.resolve("HEAD");
    const parentList = parents ?? (head ? [head] : []);
    const files = { ...this.worktree };
    const sha = createHash("sha1").update(JSON.stringify([parentList, files, message, ++this.counter])).digest("hex");
    this.commits[sha] = { parents: parentList, files, message };
    if (!parents) {
      if (this.head.startsWith("refs/")) this.refs[this.head] = sha;
      else this.head = sha;
    }
    return sha;
  }

  // Check out a branch or detach at a commit; the working tree follows.
  checkout(target) {
    if (target.startsWith("refs/")) this.head = target;
    else this.head = this.resolve(target);
    this.worktree = { ...this.commits[this.resolve("HEAD")].files };
  }

  status() {
    const head = this.resolve("HEAD");
    const committed = head ? this.commits[head].files : {};
    const lines = [];
    for (const path of new Set([...Object.keys(committed), ...Object.keys(this.worktree)])) {
      if (!(path in this.worktree)) lines.push(` D ${path}`);
      else if (!(path in committed)) lines.push(`?? ${path}`);
      else if (committed[path] !== this.worktree[path]) lines.push(` M ${path}`);
    }
    return [...lines.sort(), ...this.untracked.map(path => `?? ${path}`)];
  }

  // Mirror origin's branch: push a local commit to a remote ref, then fetch it back.
  publish(ref = "refs/heads/main", commit = this.resolve("HEAD")) {
    this.remote.refs[ref] = commit;
    if (ref === "refs/heads/main") this.refs["refs/remotes/origin/main"] = commit;
  }

  remoteRef(name) { return this.remote.refs[name] ?? null; }

  // The fake's code digest of a commit (as tests/helpers/fake_git.py computes it): every path
  // but specs/** and the plain documents, which vitr.toml excludes from code.
  codeDigest(commit) {
    const files = this.commits[this.resolve(commit)].files;
    const digest = createHash("sha256");
    for (const path of Object.keys(files).filter(path => !path.startsWith("specs/") && !NON_CODE.includes(path)).sort()) {
      digest.update(`${path}\0${createHash("sha256").update(files[path]).digest("hex")}\n`);
    }
    return digest.digest("hex");
  }

  // Writes the working tree's .json files to the working directory, for tools that read them there.
  async materialize() {
    for (const [path, text] of Object.entries(this.worktree)) {
      if (!path.endsWith(".json")) continue;
      await mkdir(dirname(join(this.workdir, path)), { recursive: true });
      await writeFile(join(this.workdir, path), text);
    }
  }

  // Runs tools/release.py with `args` against this repository; returns its exit code and output.
  async release(args, env = {}) {
    const state = join(this.workdir, ".fake-git-state.json");
    await writeFile(state, JSON.stringify({ commits: this.commits, refs: this.refs, head: this.head, status: this.status(),
      config: this.config, remote: this.remote, fetch_fails: this.fetchFails, race: this.race, checks: [], calls: [] }));
    let result;
    try {
      const { stdout, stderr } = await run("python3", ["-B", HARNESS, state, this.workdir, ...args],
        { env: { ...process.env, ...env } });
      result = { code: 0, stdout, stderr };
    } catch (error) {
      result = { code: error.code, stdout: error.stdout ?? "", stderr: error.stderr ?? "" };
    }
    const after = JSON.parse(await readFile(state, "utf8"));
    await rm(state, { force: true });
    this.refs = after.refs;
    this.remote = after.remote;
    this.checks.push(...after.checks);
    this.calls = after.calls;
    return result;
  }
}
