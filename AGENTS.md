# SOWA — Repository Rules

Permanent repository-level rules and verification commands. Slice-specific
commands, `<slice-base>`, one-off exceptions, and expected `Not verified`
items belong in the plan's `## Verification Plan`, never here.

## Checks

Permanent repository checks only. Run from the repository root.

Precondition: Node.js >=20 (`package.json` `engines.node`); `git` on `PATH` for slice tests. No install step:
zero runtime dependencies (`package.json`, `README.md`).

### Task-level (fast)

- `npm run check` — validate agent, workflow, and skill contracts (including
  skill references and compose documentation guards), permissions, and hygiene
  (`package.json` `scripts.check`; `scripts/check-contracts.mjs`).
- `npm test` — run unit tests (`package.json` `scripts.test`;
  `tests/**/*.test.mjs`).

### Slice-level (full)

- `npm run check` — full contract guard (`package.json` `scripts.check`).
- `npm test` — full unit test suite (`package.json` `scripts.test`).

### Permanent exceptions

- install: none — zero runtime dependencies; no lockfile (`package.json`,
  `README.md`).
- single test: none — use `npm test` (full suite; no single-test command
  declared) (`package.json` `scripts.test`).
- lint/format: none — no linter or formatter script/config declared
  (`package.json` `scripts`).
- typecheck: none — plain ESM JavaScript; no type checker configured
  (`package.json` `type`, `README.md`).
- build: none — `index.js` is consumed directly (`package.json` `main`,
  `README.md`).
- integration/E2E: none — unit tests mock the OpenCode V2 host; live host
  registration is manual (`README.md`, `tests/plugin.test.mjs`).
- CI: none — no CI workflow or configuration in repository.

## GitHub Issues

After finishing work on a GitHub issue and pushing that work, always update the
issue to match reality: add a comment with a brief summary and links to the
pushed commit(s) or PR, and close the issue or update its labels/state if work
remains.
