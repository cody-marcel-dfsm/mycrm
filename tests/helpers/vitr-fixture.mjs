// This checkout's installed Vitr: tools/vitr installs Vitr at the pin, with this line's
// vitr.toml and node-complete runner. Tests create no repository; they read this one checkout.
// `line` is the tree under test: the checkout itself, or Vitr's candidate copy of a commit
// (.vitr/runs/candidate-*/files), which holds no installation. The installed Vitr belongs to the
// project's one checkout, the folder holding the repository's common Git directory, so a
// candidate copy uses it as it is and never installs Vitr (an offline build sandbox cannot).
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const line = fileURLToPath(new URL("../../", import.meta.url)).replace(/\/$/, "");
export const checkout = dirname(execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"],
  { cwd: line, encoding: "utf8" }).trim());
export const vitrPython = join(checkout, ".vitr/venv/bin/python");

let installed = false;
export function ensureVitr() {
  if (!installed) execFileSync(join(checkout, "tools/vitr"), ["--version"], { stdio: "pipe" });
  installed = true;
}
