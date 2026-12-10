// Owner direction, Cody, 2026-12-10: "we don't have throw away repositories. you should have
// exactly 1 code line on this machine." No test, helper, script or tool creates a Git repository:
// no `git init` (bare or not), `git clone` or `git worktree add`. Tests use in-process fakes of
// the Git interface the code under test uses, or read the one canonical checkout.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, readFile, readdir, writeFile } from "node:fs/promises";
import { extname, join, relative } from "node:path";
import test from "node:test";

import { workspace } from "./helpers/fake-git.mjs";
import { line } from "./helpers/vitr-fixture.mjs";

const ROOTS = ["tests", "scripts", "tools"];
const SKIP = new Set(["node_modules", "__pycache__", ".vitr"]);
const CODE = new Set([".mjs", ".js", ".cjs", ".py", ".sh", ""]);
const CREATE = "(?:init|clone|worktree)";
const Q = "[\"'`]";
const DETECTORS = [
  // A runner called with "git" and an argument list holding a creating subcommand:
  // execFileSync("git", ["-c", "x", "init"]), run('git',['clone', ...]), ["git", "-C", repo, "init"].
  new RegExp(`${Q}git${Q}\\s*,\\s*\\[[^\\]]*${Q}${CREATE}${Q}`),
  new RegExp(`\\[\\s*${Q}git${Q}\\s*,[^\\]]*${Q}${CREATE}${Q}`),
  new RegExp(`${Q}git${Q}\\s*,\\s*${Q}${CREATE}${Q}`),
  // A Git wrapper whose first or second argument is the creating subcommand: git("init"), f.git(root, "clone").
  new RegExp(`\\bgit\\w*\\s*\\(\\s*(?:[\\w.$\\[\\]]+\\s*,\\s*)?${Q}${CREATE}${Q}`),
  // A command string run by a shell: "git init", `git -C x clone ...`.
  new RegExp(`${Q}\\s*(?:[^"'\`\\n]*(?:&&|;|\\|)\\s*)?git\\s+(?:-\\S+\\s+\\S+\\s+)*${CREATE}\\b`),
];

// Comments and prose never count: whole comment lines and trailing ` // ` or ` # ` comments are dropped.
function code(text) {
  return text.split("\n").map(row => {
    const trimmed = row.trim();
    if (/^(?:\/\/|#|\*|\/\*)/.test(trimmed)) return "";
    return row.replace(/\s\/\/\s.*$/, "").replace(/\s#\s.*$/, "");
  }).join("\n");
}

export function violations(text) {
  const source = code(text);
  return source.split("\n").filter(row => DETECTORS.some(pattern => pattern.test(row))).map(row => row.trim());
}

async function sources() {
  const found = [];
  const walk = async dir => {
    for (const entry of await readdir(join(line, dir), { withFileTypes: true })) {
      if (SKIP.has(entry.name)) continue;
      const name = join(dir, entry.name);
      if (entry.isDirectory()) await walk(name);
      else if (entry.isFile() && CODE.has(extname(entry.name))) found.push(name);
    }
  };
  for (const root of ROOTS) await walk(root);
  return found;
}

test("the detector finds every executable repository creation and ignores harmless text", () => {
  // Samples spell Git as GIT so this file itself holds no invocation; each is restored before checking.
  const forbidden = [
    'execFileSync("GIT", ["init", "--quiet", "--bare", "--initial-branch=main", origin]);',
    "await run('GIT',['init','-q'],{cwd:dir});",
    'execFileSync("GIT", ["clone", "--quiet", r.origin, other]);',
    'execFileSync("GIT", ["-c", "commit.gpgsign=false", "init", dir]);',
    'subprocess.run(["GIT", "init", "-q", "--bare", str(export)], check=True)',
    'subprocess.run(["GIT", "-C", str(root), "clone", url])',
    'GIT(root, "init", "-q", "--bare", "-b", "main", origin);',
    'f.GIT("init", "--quiet");',
    'await exec("GIT", ["init", "--quiet", line]);',
    'spawnSync("sh", ["-c", "GIT init -q repo && GIT add ."]);',
    'execSync(`cd x && GIT clone ${url} y`);',
    'execFileSync("GIT", ["worktree", "add", path]);',
    'cmd = "GIT -C repo init"',
  ].map(sample => sample.replaceAll("GIT", "git"));
  for (const sample of forbidden) assert.equal(violations(sample).length, 1, sample);
  const harmless = [
    "// Tests never run `GIT init` or `GIT clone`.",
    "# no GIT init in a temporary folder",
    " * GIT clone stays out of the build",
    'assert.match(text, /GIT init/);',
    'const config = ["config", "init.defaultBranch", "main"];',
    'execFileSync("GIT", ["rev-parse", "HEAD"], {cwd: line}); // never GIT init here',
    'GIT("rev-parse", "--show-toplevel")',
    'subprocess.run(["GIT", "-C", str(root), "bundle", "create", "-"])',
    'const word = "initial";',
    '"vitr @ GIT+https://github.com/example/vitr@$pin"',
  ].map(sample => sample.replaceAll("GIT", "git"));
  for (const sample of harmless) assert.deepEqual(violations(sample), [], sample);
});

test("no test, helper, script or tool creates a Git repository", async () => {
  const found = [];
  for (const name of await sources()) {
    for (const row of violations(await readFile(join(line, name), "utf8"))) found.push(`${name}: ${row}`);
  }
  assert.deepEqual(found, [], `files that create a repository:\n${found.join("\n")}`);
});

test("the files that created repositories before this change are caught at that revision", () => {
  // Read-only reads of the one checkout's history: the revision before the change still had them.
  const git = (...args) => execFileSync("git", args, { cwd: line, encoding: "utf8" }).trim();
  const added = git("log", "--diff-filter=A", "--format=%H", "--", "specs/remove-temporary-git-repositories-from-tests-and-shipment.json");
  const before = git("rev-parse", `${added.split("\n").pop()}^`);
  assert.match(before, /^[0-9a-f]{40}$/);
  for (const name of ["tests/linear-replay-sync.test.mjs", "tests/vitr-release.test.mjs", "tests/marketplace-publication.test.mjs",
    "tests/ship.test.mjs", "tests/privacy-native-provenance.test.mjs", "tests/build-project.test.mjs", "tests/vitr-ci.test.mjs",
    "tests/helpers/vitr-fixture.mjs", "tools/ship.py"]) {
    const text = execFileSync("git", ["show", `${before}:${name}`], { cwd: line, encoding: "utf8" });
    assert.ok(violations(text).length > 0, `${name} at ${before.slice(0, 12)} creates a repository`);
  }
});

test("the scan covers every code file under tests, scripts and tools", async () => {
  const names = await sources();
  for (const name of ["tests/ship.test.mjs", "tests/helpers/fake_git.py", "tools/ship.py", "tools/release.py", "tools/vitr", "scripts/check-privacy.mjs"]) {
    assert.ok(names.includes(name), name);
  }
  assert.ok(names.every(name => ROOTS.some(root => !relative(root, name).startsWith(".."))));
});

// The converted tests keep their working files in the checkout's root .vitr/work/<workflow>/,
// which the privacy and boundary scans skip and tools/vitr's installer never removes.
const CONVERTED = ["tests/linear-replay-sync.test.mjs", "tests/vitr-release.test.mjs", "tests/marketplace-publication.test.mjs",
  "tests/ship.test.mjs", "tests/privacy-native-provenance.test.mjs", "tests/build-project.test.mjs", "tests/vitr-ci.test.mjs",
  "tests/vitr-integration.test.mjs", "tests/no-temporary-repositories.test.mjs", "tests/helpers/vitr-fixture.mjs",
  "tests/helpers/fake-git.mjs", "tests/helpers/fake_git.py", "tests/helpers/fake_ship_git.py"];

test("the converted tests write no working file to the system temporary folder", async () => {
  // Spelled apart so this file holds none of the forms it looks for.
  const forms = [["tmp", "dir("].join(""), ["os.", "tmp", "dir"].join(""), ["temp", "file"].join(""), ["mkd", "temp(", "join(", "tmp"].join("")];
  for (const name of CONVERTED) {
    const text = code(await readFile(join(line, name), "utf8"));
    for (const form of forms) assert.ok(!text.includes(form), `${name} uses ${form}`);
  }
});

test("a test workspace is a fresh folder under the root .vitr/work and is removed when its test ends", async () => {
  const cleanups = [];
  const dir = await workspace({ after: cleanup => cleanups.push(cleanup) }, "no-temporary-repositories");
  assert.equal(relative(join(line, ".vitr/work/no-temporary-repositories"), join(dir, "..")), "");
  await writeFile(join(dir, "probe.txt"), "probe\n");
  assert.equal(cleanups.length, 1);
  await cleanups[0]();
  await assert.rejects(access(dir), { code: "ENOENT" });
});
