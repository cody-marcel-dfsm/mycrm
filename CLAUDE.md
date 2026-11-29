# Claude Code

Read and follow `AGENTS.md`; it is the repository contract for every agent.

Skills (canonical copies in `.agents/skills/`, plain mirrors in `.claude/skills/`):

- `my-crm-implementation` — sync-in, Vitr proposal to sealed specification,
  implementation, the specification's tests, Vitr review and release.
- `ship-it` — review and release of outstanding commits.

The reviewer is Vitr (`tools/vitr`); its reviewer instructions in
`tools/vitr-reviewer.md` belong to Vitr's own reviewer process. Run the `tools/vitr`
commands and consume their results.

Edit the `.agents/skills/` copy first and copy it unchanged into `.claude/skills/`
in the same change.
