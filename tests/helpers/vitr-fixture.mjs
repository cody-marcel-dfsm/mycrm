// This checkout's installed Vitr: tools/vitr installs Vitr at the pin, with this line's
// vitr.toml and node-complete runner. Tests create no repository; they read this one checkout.
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const line = fileURLToPath(new URL("../../", import.meta.url)).replace(/\/$/, "");
export const vitrPython = join(line, ".vitr/venv/bin/python");

let installed = false;
export function ensureVitr() {
  if (!installed) execFileSync(join(line, "tools/vitr"), ["--version"], { stdio: "pipe" });
  installed = true;
}
