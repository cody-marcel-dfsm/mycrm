// Owner direction, Cody, 2026-12-10: every model process runs in the "cheapest
// possible mode, optimized for speed", naming the model and its lowest effort
// explicitly and never inheriting a CLI default. gpt-6-luna is the Codex CLI's fast
// and affordable model, and its API accepts reasoning effort "none", its lowest.
// The active Codex task, CODEX_SELECTED_MODEL, CODEX_SELECTED_REASONING_EFFORT and
// ~/.codex/config.toml never change these settings.
export const CHILD_MODEL = "gpt-6-luna";
export const CHILD_REASONING_EFFORT = "none";

export async function selectedSettings() {
  return {model: CHILD_MODEL, reasoning_effort: CHILD_REASONING_EFFORT};
}

export async function selectedModel() { return (await selectedSettings()).model; }
