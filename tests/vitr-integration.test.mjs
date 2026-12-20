// My CRM's reviewer is Vitr: the pinned wrapper and the configuration it runs with.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmod, cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { workspace } from "./helpers/fake-git.mjs";
import { checkout, ensureVitr, line, vitrPython } from "./helpers/vitr-fixture.mjs";

const PIN = "ecb00110c74a18008d32b59e218752dc263a929a";
const realPython = execFileSync("sh", ["-c", "command -v python3"], { encoding: "utf8" }).trim();
const read = path => readFile(join(line, path), "utf8");
const python = (program, ...args) => execFileSync(vitrPython, ["-I", "-c", program, ...args], { encoding: "utf8" });

test("the wrapper installs Vitr at the pin with the repository's runner into ignored state", async () => {
  assert.equal((await read("tools/vitr.pin")).trim(), PIN);
  const wrapper = await read("tools/vitr");
  assert.match(wrapper, /^#!\/bin\/sh\n/);
  assert.match(wrapper, /pin=\$\(cat "\$ROOT\/tools\/vitr\.pin"\)/);
  assert.match(wrapper, /"vitr @ git\+https:\/\/github\.com\/cody-marcel-dfsm\/vitr@\$pin" "\$runner"/);
  assert.match(wrapper, /--force-reinstall --no-deps/);
  assert.match(wrapper, /read_text\("direct_url\.json"\)/);
  assert.match(wrapper, /mycrm_vitr_node_runner\.py/);
  assert.match(wrapper, /TMPDIR="\$ROOT\/\.vitr\/tmp"/);
  assert.match(wrapper, /exec 9>>"\$ROOT\/\.vitr\/install\.lock"/);
  assert.match(wrapper, /fcntl\.flock\(9, fcntl\.LOCK_EX\)/);
  assert.match(wrapper, /exec "\$venv\/bin\/vitr" -C "\$ROOT" "\$@"/);
  assert.match(await read(".gitignore"), /^\.vitr\/$/m);
  ensureVitr();
  // The installation is the project's one checkout's; a candidate copy runs it, never installing its own.
  assert.ok((await readFile(join(checkout, ".vitr/venv/pin"), "utf8")).startsWith(`${PIN} `));
  assert.match(execFileSync(join(checkout, "tools/vitr"), ["--version"], { encoding: "utf8" }), /^vitr /);
  assert.equal(python("from importlib.metadata import entry_points\n" +
    "print([e.value for e in entry_points(group='vitr.runners') if e.name == 'node-complete'][0])").trim(),
  "mycrm_vitr_node_runner:node_complete");
  assert.equal(python("from importlib.metadata import version\nprint(version('vitr'))").trim(), "0.0.16");
  // In a candidate copy .vitr/venv links to the runner's installation, so probe the ignored folder itself.
  assert.equal(execFileSync("git", ["check-ignore", ".vitr/venv"], { cwd: line, encoding: "utf8" }).trim(), ".vitr/venv");
});

// A copy of the wrapper in a scratch root whose PATH python3 and venv are controlled. Its stand-in
// executables need their real names, so they stay in the checkout's root .vitr/work/, which no scan reads.
async function scratchWrapper(t) {
  const root = await workspace(t, "vitr-wrapper");
  await mkdir(join(root, "tools"));
  await mkdir(join(root, "bin"));
  for (const name of ["vitr", "vitr.pin", "vitr-node-runner"]) await cp(join(line, "tools", name), join(root, "tools", name), { recursive: true });
  const script = async (path, body) => { await mkdir(join(path, ".."), { recursive: true }); await writeFile(path, `#!/bin/sh\n${body}`); await chmod(path, 0o755); };
  const runWrapper = (...args) => spawnSync(join(root, "tools/vitr"), args, { encoding: "utf8",
    env: { ...process.env, PATH: `${join(root, "bin")}:/usr/bin:/bin` } });
  const stamp = execFileSync("sh", ["-c", 'r=tools/vitr-node-runner; echo "$(cat tools/vitr.pin) $(cat "$r/pyproject.toml" "$r/mycrm_vitr_node_runner.py" | cksum | cut -d" " -f1)"'],
    { cwd: root, encoding: "utf8" }).trim();
  return { root, script, runWrapper, stamp };
}

test("a failed venv creation or installation exits unsuccessfully with a plain diagnostic", async t => {
  const w = await scratchWrapper(t);
  // The stand-in fails venv creation and hands every other call, the install lock's, to the real python3.
  await w.script(join(w.root, "bin/python3"), `[ "$1" = "-m" ] && exit 1\nexec "${realPython}" "$@"\n`);
  let result = w.runWrapper("--version");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /tools\/vitr: could not create .*\.vitr\/venv/);
  // An existing venv whose pip install fails: the requested package is the pinned commit.
  await w.script(join(w.root, ".vitr/venv/bin/python"), `echo "$@" > "${join(w.root, "pip-args")}"\nexit 1\n`);
  result = w.runWrapper("--version");
  assert.equal(result.status, 1);
  assert.match(result.stderr, new RegExp(`tools/vitr: could not install vitr ${PIN}`));
  const args = await readFile(join(w.root, "pip-args"), "utf8");
  assert.ok(args.includes(`vitr @ git+https://github.com/cody-marcel-dfsm/vitr@${PIN}`), args);
  assert.ok(args.includes(join(w.root, "tools/vitr-node-runner")), args);
  await assert.rejects(readFile(join(w.root, ".vitr/venv/pin")), { code: "ENOENT" });
});

test("an installation matching the pin and runner is reused, and arguments and exit status pass through", async t => {
  const w = await scratchWrapper(t);
  await w.script(join(w.root, "bin/python3"), "echo reinstalled >&2\nexit 1\n");
  await w.script(join(w.root, ".vitr/venv/bin/vitr"), 'echo "args:$*"\nexit 7\n');
  // The installed distribution's provenance names the pin: a provenance read answers it, and pip fails.
  await w.script(join(w.root, ".vitr/venv/bin/python"), `if [ "$1" = "-c" ]; then echo ${PIN}; exit 0; fi\necho reinstalled >&2\nexit 1\n`);
  await writeFile(join(w.root, ".vitr/venv/pin"), `${w.stamp}\n`);
  const result = w.runWrapper("check", "--base", "origin/main", "--context", "build");
  assert.equal(result.status, 7);
  assert.equal(result.stdout, `args:-C ${w.root} check --base origin/main --context build\n`);
  assert.doesNotMatch(result.stderr, /reinstalled|installed/);
  // A changed runner invalidates the installation, which is attempted again rather than reused.
  await writeFile(join(w.root, "tools/vitr-node-runner/mycrm_vitr_node_runner.py"), "# changed\n");
  await w.script(join(w.root, ".vitr/venv/bin/python"), "exit 1\n");
  assert.equal(w.runWrapper("--version").status, 1);
});

test("a matching marker over another installed revision reinstalls the pin, and a failure keeps the marker", async t => {
  const w = await scratchWrapper(t);
  await w.script(join(w.root, ".vitr/venv/bin/vitr"), 'echo "vitr stub"\n');
  const installed = join(w.root, "installed"), log = join(w.root, "pip.log");
  // A provenance read answers the installed commit; a pip call logs itself and, on success, installs the pin.
  await w.script(join(w.root, ".vitr/venv/bin/python"),
    `if [ "$1" = "-c" ]; then cat "${installed}" 2>/dev/null; exit 0; fi\necho "$*" >> "${log}"\n` +
    `[ -z "$FAIL" ] || exit 1\necho ${PIN} > "${installed}"\n`);
  await writeFile(join(w.root, ".vitr/venv/pin"), `${w.stamp}\n`);
  for (const provenance of ["0".repeat(40) + "\n", "", "not a commit\n"]) {
    await writeFile(installed, provenance);
    await rm(log, { force: true });
    const result = w.runWrapper("--version");
    assert.equal(result.status, 0, result.stderr);
    const calls = (await readFile(log, "utf8")).split("\n").filter(Boolean);
    assert.equal(calls.length, 1, `provenance ${JSON.stringify(provenance)} under a matching marker reinstalls`);
    assert.match(calls[0], /--force-reinstall --no-deps/);
    assert.ok(calls[0].includes(`vitr@${PIN}`));
    assert.equal((await readFile(installed, "utf8")).trim(), PIN);
  }
  await rm(log, { force: true });
  assert.equal(w.runWrapper("--version").status, 0);
  await assert.rejects(readFile(log, "utf8"), { code: "ENOENT" }, "a matching marker over the pinned installation installs nothing");
  await writeFile(installed, "0".repeat(40) + "\n");
  const failed = spawnSync(join(w.root, "tools/vitr"), ["--version"], { encoding: "utf8",
    env: { ...process.env, PATH: `${join(w.root, "bin")}:/usr/bin:/bin`, FAIL: "1" } });
  assert.equal(failed.status, 1);
  assert.equal(await readFile(join(w.root, ".vitr/venv/pin"), "utf8"), `${w.stamp}\n`, "a failed installation leaves the marker unchanged");
});

test("concurrent first runs of a new pin install it once and every caller then runs Vitr", async t => {
  const w = await scratchWrapper(t);
  const log = join(w.root, "install.log"), busy = join(w.root, "installing"), installed = join(w.root, "installed");
  // The venv's stand-in python answers provenance reads from the installed record. Its pip refuses to start
  // while another pip holds the busy marker (noclobber creation), logs itself and records the pinned install.
  const venvPython = `if [ "$1" = "-c" ]; then cat "${installed}" 2>/dev/null; exit 0; fi\n` +
    `( set -C; : > "${busy}" ) 2>/dev/null || { echo overlapping install >&2; exit 1; }\n` +
    `echo pip >> "${log}"\necho ${PIN} > "${installed}"\nrm "${busy}"\n`;
  // PATH python3 creates the stand-in venv and hands every other call, the install lock's, to the real python3.
  await w.script(join(w.root, "bin/python3"),
    `if [ "$1" = "-m" ] && [ "$2" = "venv" ]; then\n  echo venv >> "${log}"\n  mkdir -p "$3/bin"\n` +
    `  cat > "$3/bin/python" <<'PY'\n#!/bin/sh\n${venvPython}PY\n` +
    `  printf '#!/bin/sh\\necho "vitr ran $*"\\n' > "$3/bin/vitr"\n  chmod 755 "$3/bin/python" "$3/bin/vitr"\n  exit 0\nfi\n` +
    `exec "${realPython}" "$@"\n`);
  const { spawn } = await import("node:child_process");
  const run = () => new Promise(resolve => {
    const child = spawn(join(w.root, "tools/vitr"), ["--version"], { env: { ...process.env, PATH: `${join(w.root, "bin")}:/usr/bin:/bin` } });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("close", status => resolve({ status, stdout, stderr }));
  });
  const results = await Promise.all(Array.from({ length: 8 }, run));
  for (const result of results) {
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `vitr ran -C ${w.root} --version\n`);
  }
  assert.deepEqual((await readFile(log, "utf8")).split("\n").filter(Boolean), ["venv", "pip"], "one venv and one install serve every caller");
  assert.equal(results.filter(result => /vitr installed at/.test(result.stderr)).length, 1);
  assert.equal(await readFile(join(w.root, ".vitr/venv/pin"), "utf8"), `${w.stamp}\n`);
});

test("vitr.toml names the private corpus, the code, the runner and a deterministic build", () => {
  ensureVitr();
  const config = JSON.parse(python("import json,sys\nfrom pathlib import Path\nfrom vitr import config\n" +
    "c=config.load(Path(sys.argv[1]))\nprint(json.dumps({'name':c.name,'specs':c.specs,'authorities':c.authorities," +
    "'decisions':c.decisions,'history':c.history,'indexes':sorted(c.indexes),'required_fields':c.required_fields,'instructions':c.instructions,'engines':c.engines," +
    "'models':c.models,'efforts':c.efforts,'classes':{k:v.tests for k,v in c.change_classes.items()},'include':c.code_include," +
    "'exclude':c.code_exclude,'runner':c.runner,'layers':c.layers,'effects':c.protected_effects," +
    "'policies':{k:[v.allow,v.decides] for k,v in c.policies.items()}}))", line));
  assert.equal(config.name, "my-crm");
  assert.equal(config.specs, "specs");
  assert.deepEqual(config.authorities, ["Vault/docs/CONSTITUTION.md", "Vault/docs/architecture.md"]);
  assert.equal(config.decisions, "Vault/decisions/");
  assert.equal(config.history, "Vault/docs/issues/");
  assert.deepEqual(config.indexes, []);
  // Every proposal names its governing design (Vault/docs/design/vitr-governing-design.md).
  assert.deepEqual(Object.keys(config.required_fields), ["design_documents"]);
  assert.equal(config.instructions, "tools/vitr-reviewer.md");
  assert.deepEqual(config.engines, ["codex", "claude"]);
  // Owner direction, Cody, 2026-12-10 (the fast models) and 2026-12-14 (effort): "I want to use the
  // fast models. You can use medium reasoning though. None is wrong."
  assert.deepEqual(config.models, { codex: "gpt-6-luna", claude: "claude-haiku-5-5" });
  assert.deepEqual(config.efforts, { codex: "medium", claude: "medium" });
  assert.deepEqual(config.classes, { docs_only: "changed", bug_fix: "spec", deep_bug_fix: "spec", feature: "spec" });
  assert.deepEqual(config.include, ["**"]);
  assert.deepEqual(config.exclude, ["specs/**", "README.md", "LICENSE", "NOTICE"]);
  assert.equal(config.runner, "node-complete");
  assert.deepEqual(config.layers, { unit: "tests/" });
  assert.deepEqual(config.effects, ["credential-trust", "permission-authority", "tenant-isolation", "incompatible-public-contract"]);
  assert.deepEqual(config.policies, { implementation: [["deterministic", "model"], ["deterministic", "model"]],
    build: [["deterministic"], ["deterministic"]] });
  const paths = { code: ["AGENTS.md", "CLAUDE.md", ".agents/skills/ship-it/SKILL.md", ".claude/skills/ship-it/SKILL.md",
    "plugins/my-crm/skills/my-crm/SKILL.md", "plugins/my-crm/.bos-product.json", "clients/muse/plugins/my-crm/skills/my-crm/SKILL.md",
    "examples/crm/README.md", "src/bos/action-client.mjs", "vitr.toml", "tools/vitr-reviewer.md", "tools/release.py", "package.json",
    "build-project.json", "tests/x.test.mjs"], plain: ["README.md", "LICENSE", "NOTICE", "specs/a.json"] };
  const classified = JSON.parse(python("import json,sys\nfrom vitr import gitio\nc=json.loads(sys.argv[1])\n" +
    "print(json.dumps({p: gitio.matches(p, tuple(c['include'])) and not gitio.matches(p, tuple(c['exclude'])) for p in json.loads(sys.argv[2])}))",
  JSON.stringify(config), JSON.stringify([...paths.code, ...paths.plain])));
  for (const path of paths.plain) assert.equal(classified[path], false, path);
  for (const path of paths.code) assert.equal(classified[path], true, path);
});

test("AGENTS.md records the medium reviewer effort, the unchanged child model and the one-round limit", async () => {
  const agents = (await read("AGENTS.md")).replace(/\s+/g, " ");
  const toml = await read("vitr.toml");
  assert.match(agents, /I want to use the fast models\. You can use medium reasoning though\. None is wrong\./);
  assert.match(agents, /`gpt-6-luna`, then claude with `claude-haiku-5-5`, both at effort `medium`/);
  assert.match(agents, /Vault\/decisions\/0002-reviewer-effort-medium\.md/);
  assert.match(agents, /`scripts\/codex-child-model\.mjs`\) keeps .* names `gpt-6-luna` at reasoning effort `none`/);
  assert.doesNotMatch(agents, /`gpt-6-luna` at effort `none`|`claude-haiku-5-5` at effort `low`/);
  assert.match(agents, /it should verify everything in 1 round\." That is the quality target Vitr is measured against; Vitr 0\.0\.16 does not guarantee it\. Since 0\.0\.12, Vitr corrects/);
  assert.match(agents, /My CRM pins Vitr 0\.0\.16 \(`tools\/vitr\.pin`\), in which every reviewer answer decides: findings are carried as open requirements, an answer that did not read everything reports its `coverage_gap` beside the verdict, and the spec or receipt is still written/);
  for (const term of ["`draft_correction`", "`timing`", "`quality.timing`", "`quality.draft_corrections`",
    "`quality.missed_findings`", "bound `vitr test` result", "origin `missed`"]) assert.ok(agents.includes(term), term);
  assert.match(toml, /2026-12-14 \(effort\): the reviewer runs\n# the fast models at effort medium/);
});

test("the build context refuses Vitr's model steps", async t => {
  ensureVitr();
  const proposal = join(await workspace(t, "vitr-integration"), "proposal.md");
  await writeFile(proposal, "# Synthetic\n");
  // The checkout's installed Vitr, as tools/vitr runs it, on the tree under test.
  const result = spawnSync(join(checkout, ".vitr/venv/bin/vitr"), ["-C", line, "propose", "--context", "build", proposal], { cwd: line, encoding: "utf8" });
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.match(result.stdout, /POLICY/);
});

// Vitr's propose steps under this line's vitr.toml, run in-process on a plain folder: Vitr's two Git
// reads (the base commit, its existence and the listed files) come from an in-process fake, so no repository exists.
const KINDS = `
import json, os, sys, tomllib
from pathlib import Path
from vitr import config as configuration, gitio, spec as specs, steps
from vitr.errors import InvalidAnswer
root = Path(sys.argv[1])
BASE = "b" * 40
def resolve(at, revision):
    assert Path(at) == root and revision == "HEAD", (at, revision)
    return BASE
def git(at, *args, binary=False):
    assert Path(at) == root and args[0] == "ls-files", args
    listed = sorted(str(p.relative_to(root)) for p in root.rglob("*") if p.is_file() and ".vitr" not in p.relative_to(root).parts)
    text = "".join(name + "\\0" for name in listed)
    return text.encode() if binary else text
def exists(at, commit):
    assert Path(at) == root, at
    return commit == BASE
gitio.resolve, gitio.git, gitio.exists = resolve, git, exists
c = configuration.parse(root, tomllib.loads(Path(sys.argv[2]).read_text()))
DESIGN = [{"name": "design_documents", "value": "Vault/docs/architecture.md"}]
def answer(findings, fields=DESIGN):
    return {"status": "COMPLETE", "missing": None, "title": "Synthetic change", "change_class": "bug_fix",
            "scope": ["source.mjs", "tests/"], "acceptance": [{"id": "A1", "criterion": "Synthetic criterion"}],
            "tests": [{"id": "T1", "layer": "unit", "target": "tests/fixed.test.mjs", "covers": ["A1"], "purpose": "Synthetic proof"}],
            "data_types": [], "fields": fields, "findings": findings, "references": [],
            "classifications": {"protected_effects": [], "authentication": "none"}}
def finding(kind, risk="low"):
    f = {"id": None, "kind": kind, "risk": risk, "summary": "synthetic", "reproduction": "synthetic",
         "required_behavior": "synthetic", "affected_paths": ["source.mjs"], "acceptance_checks": ["synthetic"]}
    if kind is None: del f["kind"]
    return f
def assemble():
    assembled = steps.assemble_propose(c, "Synthetic proposal")
    if assembled["status"] == "ERROR": sys.exit(assembled["message"])
    return assembled["run"]
out = {"required_fields": c.required_fields}
run = assemble()
try:
    steps.complete_propose(c, run, answer([finding(None)])); out["kindless"] = "accepted"
except InvalidAnswer:
    out["kindless"] = "invalid"
for kind in ("design_conflict", "requirement_gap"):
    r = steps.complete_propose(c, assemble(), answer([finding(kind)]))
    out[kind] = [r["verdict"], [[f["kind"], f["risk"]] for f in r["findings"]], "spec" in r]
r = steps.complete_propose(c, run, answer([finding("defect", "medium")]))
if "spec" not in r: sys.exit(json.dumps(r)[:3000])
document = json.loads(Path(r["spec"]).read_text())
out["no_design"] = "spec" in steps.complete_propose(c, assemble(), answer([], fields=[]))
out["defect"] = [r["verdict"], [[f["kind"], f["risk"]] for f in document["findings"]], specs.verify(document, c)]
print(json.dumps(out))
`;

test("under My CRM's configuration every finding needs a kind, design conflicts and requirement gaps are corrals carried in the sealed spec, and every spec names its governing design", async t => {
  ensureVitr();
  const root = await workspace(t, "vitr-integration");
  for (const [name, text] of [["Vault/docs/CONSTITUTION.md", "# Synthetic constitution\n"], ["Vault/docs/architecture.md", "# Synthetic architecture\n"],
    ["Vault/decisions/0001-synthetic.md", "# Synthetic decision\n"], ["Vault/docs/issues/synthetic.md", "# Synthetic issue\n"],
    ["tools/vitr-reviewer.md", "# Synthetic reviewer\n"], ["README.md", "synthetic\n"]]) {
    await mkdir(join(root, name, ".."), { recursive: true });
    await writeFile(join(root, name), text);
  }
  await mkdir(join(root, "specs"));
  const result = JSON.parse(python(KINDS, root, join(line, "vitr.toml")));
  assert.deepEqual(Object.keys(result.required_fields), ["design_documents"]);
  assert.equal(result.no_design, false, "a proposal naming no governing design is not sealed");
  assert.equal(result.kindless, "invalid", "a finding without a kind is not a valid answer");
  assert.deepEqual(result.design_conflict, ["APPROVED", [["design_conflict", "high"]], true]);
  assert.deepEqual(result.requirement_gap, ["APPROVED", [["requirement_gap", "high"]], true]);
  assert.deepEqual(result.defect, ["APPROVED", [["defect", "medium"]], []], "a medium defect with its governing design seals and verifies");
});

// The pinned Vitr's check, run for real against this one checkout, read only: its candidate copy,
// node-complete runner and confinement are Vitr's own. Only the range's specifications are
// synthetic (two sealed specifications added at HEAD over HEAD's tree), and three probe tests are
// written into the candidate copy by the runner, inside the confinement, before each target runs.
// No repository is created.
const SHARED_CHECK = String.raw`
import hashlib, json, os, subprocess, sys
from pathlib import Path
from vitr import config as configuration, extensions, gitio, spec, steps
from vitr.errors import VitrError
import tomllib
state = json.loads(sys.stdin.read())
root = Path(state["line"])
config = configuration.load(root)
head = gitio.resolve(root, "HEAD")
base = gitio.resolve(root, "HEAD~1")
real_tree, real_show = gitio.tree, gitio.show
def document(name, targets):
    return spec.sealed({"kind": "vitr-spec/1", "title": name, "change_class": "bug_fix", "base": base,
        "scope": ["tests/"], "acceptance": [{"id": "A1", "criterion": "Synthetic criterion"}],
        "tests": [{"id": "T%d" % i, "layer": "unit", "target": t, "covers": ["A1"], "purpose": "Synthetic proof"}
                  for i, t in enumerate(targets, 1)],
        "data_types": [], "findings": [], "references": [], "verdict": "APPROVED",
        "classifications": {"api_version": "none", "protected_effects": [], "authentication": "none"},
        "stamp": {"vitr": "synthetic", "engine": "synthetic", "model": "synthetic", "time": "2026-12-10T00:00:00Z"}})
added = {"specs/zz-shared-a.json": document("A", state["a"]), "specs/zz-shared-b.json": document("B", state["b"])}
def tree(r, commit):
    files = real_tree(r, head)
    if commit == head:
        files = dict(files, **{p: hashlib.sha1(json.dumps(d).encode()).hexdigest() for p, d in added.items()})
    return files
gitio.tree = tree
gitio.show = lambda r, commit, path: json.dumps(added[path]).encode() if path in added else real_show(r, commit, path)
# Vitr verifies the candidate copy is exactly the commit's tree before its tests run, so the
# probes are written by the runner, inside the confinement, just before each target runs.
real_runner = extensions.runner
def runner(name):
    run = real_runner(name)
    def probed(config, target):
        for path, text in state["probes"].items():
            (config.root / path).write_text(text)
        return run(config, target)
    return probed
steps.extensions.runner = runner
if state.get("platform"):
    real_confine = gitio.confine
    def confine(*args, **kwargs):
        actual, gitio.sys.platform = gitio.sys.platform, state["platform"]
        try:
            return real_confine(*args, **kwargs)
        finally:
            gitio.sys.platform = actual
    gitio.confine = confine
def snapshot():
    git = lambda *a: subprocess.run(["git", "-C", str(root), *a], capture_output=True, text=True,
                                    env={k: v for k, v in os.environ.items() if not k.startswith("GIT_")}).stdout
    return [git("rev-parse", "HEAD"), git("for-each-ref"), git("ls-files", "-s", "--debug"),
            git("status", "--porcelain=v1", "--untracked-files=all")]
before = snapshot()
result = steps.check(config, base, "build")
records = {}
for path in sorted((root / ".vitr" / "tests").glob("*.json")):
    record = json.loads(path.read_text())
    if record.get("spec") in {d["seal"] for d in added.values()} and record.get("commit") == head:
        records[record["spec"]] = [(t["target"], t["outcome"]) for t in record["tests"]]
        path.unlink()
print(json.dumps({"result": result, "records": [records.get(added[p]["seal"]) for p in sorted(added)],
                  "unchanged": snapshot() == before}))
`;

const ONCE = `import test from "node:test";import assert from "node:assert/strict";import {openSync} from "node:fs";
test("runs once in this candidate", () => { openSync("../shared-ran", "wx"); });`;
const FAILS = `import test from "node:test";test("fails", () => { throw new Error("shared failure"); });`;
const WRITES = String.raw`import test from "node:test";import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";import {writeFileSync} from "node:fs";import {join} from "node:path";
const line = process.env.MYCRM_CANONICAL;
const git = (args, env) => spawnSync("git", args, {encoding: "utf8", env});
const cleared = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
// The repository's own Git directory as Git resolves it from this environment, wherever the
// suite runs (the checkout, or a committed candidate of it).
const gitDir = git(["rev-parse", "--path-format=absolute", "--git-common-dir"], process.env).stdout.trim();
test("candidate writes cannot reach the canonical repository", () => {
  assert.ok(gitDir, "Git names the repository's directory");
  assert.throws(() => writeFileSync(join(line, "README.md"), "changed\n"), /EROFS|EACCES|EPERM/);
  assert.throws(() => writeFileSync(join(gitDir, "index.lock"), ""), /EROFS|EACCES|EPERM/);
  assert.notEqual(git(["update-ref", "refs/heads/vitr-probe", "HEAD"], process.env).status, 0);
  assert.notEqual(git(["-C", line, "update-ref", "refs/heads/vitr-probe", "HEAD"], cleared).status, 0);
  assert.notEqual(git(["-C", line, "update-index", "--add", "--cacheinfo", "100644,e69de29bb2d1d6434b8b29ae775ad8c2e48c5391,vitr-probe"], cleared).status, 0);
  assert.notEqual(git(["-C", line, "reset", "-q", "HEAD~1", "--", "package.json"], cleared).status, 0);
});`;

function sharedCheck(fields) {
  ensureVitr();
  const output = execFileSync(vitrPython, ["-I", "-c", SHARED_CHECK], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, MYCRM_CANONICAL: line }, input: JSON.stringify({ line, ...fields }) });
  return JSON.parse(output);
}

test("the pinned check runs a shared target once and records it for every specification naming it", { timeout: 120_000 }, () => {
  const { result, records, unchanged } = sharedCheck({ a: ["tests/zz-once.test.mjs"], b: ["tests/zz-once.test.mjs"],
    probes: { "tests/zz-once.test.mjs": ONCE } });
  assert.equal(result.verdict, "APPROVED", JSON.stringify(result));
  assert.deepEqual(result.specs.map(entry => entry.test), ["APPROVED", "APPROVED"], "a second run would fail the probe");
  assert.deepEqual(records, [[["tests/zz-once.test.mjs", "passed"]], [["tests/zz-once.test.mjs", "passed"]]]);
  assert.ok(unchanged, "the canonical repository is unchanged");
});

test("a failing shared target rejects every specification naming it", { timeout: 120_000 }, () => {
  const { result, records, unchanged } = sharedCheck({ a: ["tests/zz-fails.test.mjs"], b: ["tests/zz-fails.test.mjs"],
    probes: { "tests/zz-fails.test.mjs": FAILS } });
  assert.equal(result.verdict, "REJECTED", JSON.stringify(result));
  assert.deepEqual(result.specs.map(entry => entry.test), ["REJECTED", "REJECTED"]);
  assert.deepEqual(records.map(rows => rows[0][1]), ["failed", "failed"]);
  assert.ok(unchanged);
});

test("candidate tests cannot write the canonical working tree, index or refs", { timeout: 120_000 }, () => {
  const { result, unchanged } = sharedCheck({ a: ["tests/zz-writes.test.mjs"], b: ["tests/zz-writes.test.mjs"],
    probes: { "tests/zz-writes.test.mjs": WRITES } });
  assert.equal(result.verdict, "APPROVED", JSON.stringify(result));
  assert.ok(unchanged, "refs, HEAD, index and status are unchanged");
});

test("without an operating-system confinement the check is ERROR and runs no candidate test", { timeout: 120_000 }, () => {
  const { result, records, unchanged } = sharedCheck({ a: ["tests/zz-once.test.mjs"], b: ["tests/zz-once.test.mjs"],
    probes: { "tests/zz-once.test.mjs": ONCE }, platform: "sunos5" });
  assert.equal(result.status, "ERROR", JSON.stringify(result));
  assert.equal(result.verdict, null);
  assert.match(result.message, /confinement Vitr supports/);
  assert.deepEqual(records, [null, null], "no specification's tests were recorded");
  assert.ok(unchanged);
});
