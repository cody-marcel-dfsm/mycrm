import assert from "node:assert/strict";
import {access, cp, mkdtemp, readFile, realpath, rm, writeFile} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {pathToFileURL} from "node:url";

import {buildRelease, releaseDirectory} from "../scripts/build-release.mjs";
import {checkRelease, RUNTIME_VERIFICATION_TOOLS} from "../scripts/check-release.mjs";
import {installLocal, verifyNativeRuntime} from "../scripts/codex-local-install.mjs";
import {repositoryRoot, stableJson} from "../scripts/release-utils.mjs";

const packageVersion = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")).version;
let releaseTestQueue = Promise.resolve();

function serializedReleaseTest(name, body) {
  test(name, async (context) => {
    const previous = releaseTestQueue;
    let release;
    releaseTestQueue = new Promise((resolve) => { release = resolve; });
    await previous;
    try {
      return await body(context);
    } finally {
      release();
    }
  });
}

serializedReleaseTest("release contains only My CRM-owned files and no frozen BOS artifact", async () => {
  const release = await buildRelease();
  await checkRelease();
  const product = JSON.parse(await readFile(path.join(releaseDirectory, ".bos-product.json"), "utf8"));
  assert.deepEqual(product.runtime_verification_tools, RUNTIME_VERIFICATION_TOOLS);
  assert.equal(product.runtime_verification_tools.some((name) => name.startsWith("education_center_")), false);
  assert.equal(Object.keys(release).some((key) => /bos.*(bundle|archive).*sha/i.test(key)), false);
  assert.equal(release.files.some(({path: relative}) => relative.startsWith("contracts/") || /provenance|\.tgz$|\.tar\.gz$/.test(relative)), false);
});

serializedReleaseTest("release rejects Education Center runtime-verification ownership names", async (context) => {
  await buildRelease();
  const temporary = await mkdtemp(path.join(os.tmpdir(), "my-crm-ownership-"));
  context.after(() => rm(temporary, {recursive: true, force: true}));
  await cp(releaseDirectory, temporary, {recursive: true});
  const productPath = path.join(temporary, ".bos-product.json");
  const product = JSON.parse(await readFile(productPath, "utf8"));
  product.runtime_verification_tools[2] = "education_center_search_leads";
  await writeFile(productPath, stableJson(product));
  await assert.rejects(checkRelease({directory: temporary}), /must not claim Education Center runtime-verification ownership names/);
});

function nativeHarness({root = repositoryRoot, directory = releaseDirectory} = {}) {
  let marketplaceAdded = false;
  let pluginAdded = false;
  const calls = [];
  const runCommand = async (args) => {
    calls.push(args);
    const key = args.filter((value) => value !== "--json").join(" ");
    if (key === "plugin marketplace list") return stableJson({marketplaces: marketplaceAdded ? [{name: "my-crm-local", root, marketplaceSource: {sourceType: "local", source: root}}] : []});
    if (key === `plugin marketplace add ${root}`) { marketplaceAdded = true; return stableJson({name: "my-crm-local"}); }
    if (key === "plugin list") return stableJson({installed: [
      {pluginId: "bos@synthetic", name: "bos", version: "1.0.0", installed: true, enabled: true},
      {pluginId: "education-center@synthetic", name: "education-center", version: "1.0.0", installed: true, enabled: true},
      ...(pluginAdded ? [{pluginId: "my-crm@my-crm-local", name: "my-crm", version: packageVersion, installed: true, enabled: true, source: {source: "local", path: directory}}] : [])
    ]});
    if (key === "plugin add my-crm@my-crm-local") { pluginAdded = true; return stableJson({pluginId: "my-crm@my-crm-local", installedPath: directory}); }
    throw new Error(`Unexpected native command: ${key}`);
  };
  return {calls, runCommand};
}

serializedReleaseTest("native install verifies BOS presence without pinning BOS package bytes", async () => {
  const harness = nativeHarness();
  const result = await installLocal({runCommand: harness.runCommand, installedDirectoryFor: () => releaseDirectory});
  assert.equal(result.bosPluginId, "bos@synthetic");
  assert.equal(result.educationCenterPluginId, "education-center@synthetic");
  assert.deepEqual(result.runtimeVerificationTools, RUNTIME_VERIFICATION_TOOLS);
  assert.equal(result.release.version, packageVersion);
  await verifyNativeRuntime({runCommand: harness.runCommand, expectedDirectory: releaseDirectory});
});

serializedReleaseTest("same-version changed My CRM bytes fail closed", async (context) => {
  await buildRelease();
  const temporary = await mkdtemp(path.join(os.tmpdir(), "my-crm-synthetic-install-"));
  context.after(() => rm(temporary, {recursive: true, force: true}));
  await cp(releaseDirectory, temporary, {recursive: true});
  await writeFile(path.join(temporary, "README.md"), "tampered\n");
  const runCommand = async (args) => {
    const key = args.filter((value) => value !== "--json").join(" ");
    if (key === "plugin marketplace list") return stableJson({marketplaces: [{name: "my-crm-local", root: repositoryRoot, marketplaceSource: {sourceType: "local", source: repositoryRoot}}]});
    if (key === "plugin list") return stableJson({installed: [
      {pluginId: "bos@synthetic", name: "bos", version: "1.0.0", installed: true, enabled: true},
      {pluginId: "education-center@synthetic", name: "education-center", version: "1.0.0", installed: true, enabled: true},
      {pluginId: "my-crm@my-crm-local", name: "my-crm", version: packageVersion, installed: true, enabled: true, source: {source: "local", path: releaseDirectory}}
    ]});
    throw new Error(`Unexpected native command: ${key}`);
  };
  await assert.rejects(installLocal({runCommand, installedDirectoryFor: () => temporary}), /bump the package version/);
});

// The installed dependencies Node resolves for this checkout: its own node_modules, or, for a
// committed candidate copy of it (which carries tracked files only), the nearest one above it.
async function installedDependencies(start) {
  for (let directory = start; ; directory = path.dirname(directory)) {
    const candidate = path.join(directory, "node_modules");
    if (await access(path.join(candidate, "ajv", "package.json")).then(() => true, () => false)) return candidate;
    if (path.dirname(directory) === directory) throw new Error(`No installed dependencies above ${start}`);
  }
}

serializedReleaseTest("fresh public checkout installs without private maintainer review state", async (context) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "my-crm-public-checkout-")));
  context.after(() => rm(root, {recursive: true, force: true}));
  for (const name of ["package.json", "package-lock.json", "plugins", "clients", "scripts", "src", "examples", "config", "README.md", "LICENSE", "NOTICE"]) await cp(path.join(repositoryRoot, name), path.join(root, name), {recursive: true});
  await cp(await installedDependencies(repositoryRoot), path.join(root, "node_modules"), {recursive: true});
  await assert.rejects(access(path.join(root, ".vitr")), {code: "ENOENT"});
  const publicHelper = await import(pathToFileURL(path.join(root, "scripts/codex-local-install.mjs")).href);
  const directory = path.join(root, "dist/my-crm"), harness = nativeHarness({root, directory});
  const result = await publicHelper.installLocal({runCommand: harness.runCommand, installedDirectoryFor: () => directory});
  assert.equal(result.release.version, packageVersion);
  assert.ok(harness.calls.some((args) => args.slice(0, 2).join(" ") === "plugin add"));
  await assert.rejects(access(path.join(root, ".vitr")), {code: "ENOENT"});
});

serializedReleaseTest("the release carries no maintainer review or release tooling and no private material", async () => {
  const release = await buildRelease();
  await checkRelease();
  const files = release.files.map(({path: relative}) => relative);
  for (const relative of files) {
    assert.doesNotMatch(relative, /^(?:\.vitr|tools|specs|Vault|\.agents|\.claude|\.github|\.githooks|tests|scripts)\/|(?:^|\/)(?:\.vitr|Vault)\//, relative);
    assert.doesNotMatch(relative, /(?:^|\/)(?:vitr\.toml|vitr\.pin|vitr-reviewer\.md|release\.py|AGENTS\.md|CLAUDE\.md|build-project\.json)$/, relative);
  }
  for (const relative of files.filter((name) => name !== "README.md" && /\.(?:md|json|mjs)$/.test(name))) {
    const text = await readFile(path.join(releaseDirectory, relative), "utf8");
    assert.doesNotMatch(text, /tools\/vitr|vitr\.toml|oracle:review|oracle:proposal|validation-selection|publication-checkpoint/, relative);
  }
});
