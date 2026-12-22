# SOWA Init Command Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Register an argument-less `/sowa-init` OpenCode V2 slash command from the SOWA plugin that submits a fixed prompt with the `sowa-config` skill attached so the agent helps configure SOWA in the project through the skill workflow.

**Architecture:** Export `registerInitCommand` and command constants from `index.js`; it registers `sowa-init` through `ctx.command.transform` and its `execute` forwards a fixed `PromptInput` with `skills: [{ id: 'sowa-config' }]` through `ctx.session.prompt`. Wire it into `setup` after skill registration, gated on the setup-time `sowa-config` registration, with graceful degradation and async-safe disposal. Document the command in `README.md`.

**Tech Stack:** Node.js >=20 ESM, `node:test`, OpenCode V2 plugin contracts (mocked in unit tests).

**Spec:** `docs/superpowers/specs/2026-12-21-sowa-init-command-design.md`

## Global Constraints

- SOWA stays pure ESM JavaScript with zero runtime dependencies; Node.js `>=20` (`package.json` `engines.node`).
- Do not edit `AGENTS.md`, `package.json`, `.sowa/config.json`, `rules/workflow.md`, `agents/`, `skills/`, `scripts/check-contracts.mjs`, CLI scripts, or config schema/validator code.
- All new and modified files are UTF-8 without BOM, LF, final newline (`.gitattributes` `* text=auto eol=lf`).
- Spec and plan documents remain untracked under `docs/`; task commits include only the files listed in each task.
- Code comments and identifiers must not cite specs, plans, docs, ADRs, or checklists; state only the runtime reason.
- The command is strictly argument-less: the submitted `text` is always the fixed prompt constant; invocation `prompt.text` arguments are ignored and never concatenated or processed.
- Skill attachment is deterministic: `skills` contains `{ id: 'sowa-config' }`; existing skill entries are preserved, never mutated, filtered, or duplicated, and malformed entries (`null`, primitives, non-array `skills`) must not throw.
- `delivery` is set on the submitted prompt only when the invocation provides a defined `delivery`; do not read `prompt.delivery` as a fallback.
- Setup gating is a setup-time snapshot: the command registers only when the plugin registered `sowa-config` in the same setup pass; later `ctx.skill.reload()` events do not re-gate or unregister it. `/sowa-init` is allowed in any current session (no child/subagent rejection check).
- Automated tests never invoke a live OpenCode host; live-host command discovery, invocation, skill attachment, and prompt admission are manual verification and expected `Not verified`.
- Keep all existing slice, lifecycle, guard, CLI, compaction, skill, and contract tests passing; only the intentional harness update listed in Task 2 is allowed.

## Review Focus

1. Invocation with trailing argument text (`prompt.text` non-empty): the submitted prompt still uses only the fixed `SOWA_INIT_PROMPT` and ignores argument text — covered by the execute payload test in Task 1.
2. Malformed or pre-existing skill attachments: `prompt.skills` non-array, `null`/primitive entries, or an existing `sowa-config` entry with `mention` must not throw, filter, mutate, or duplicate — covered by the skill merge tests in Task 1.
3. Partial host capabilities and skill gating: missing `ctx.command.transform`, missing `ctx.session.prompt`, missing/failing skill registration warn and skip the command while agents, tools, hooks, and cleanup still work — covered by helper tests in Task 1 and setup tests in Task 2.
4. Registration and cleanup failures: transform rejection, unsupported `draft.add`, `draft.add` throw, synchronous dispose throw, and rejected async dispose are isolated/logged without breaking setup, cleanup, or causing unhandled rejections — covered by Task 1 helper tests and Task 2 setup tests.
5. Setup-time snapshot and session scope: command registers only when `sowa-config` was registered at setup and executes without any session lookup/child-session rejection — covered by Task 2 setup tests and Task 1 execute fixtures (no `session.get` mock).

## Verification Plan

- **Pipeline audit:** `skipped (unchanged since 90e4594899c765dbc3915f7fdd8e0d4e8098bdfc)`. `AGENTS.md` `## Checks` has Task-level/Slice-level sections; `git diff 90e4594899c765dbc3915f7fdd8e0d4e8098bdfc..HEAD --stat -- AGENTS.md package.json .gitattributes .github .gitlab-ci.yml` is empty, no manifests/CI/lint/type/build configs were added, and the checks section was not edited.
- **Slice base:** `95a57158e40ef33de2a414122c6b6833280612e9` (current HEAD; parent of the Task 1 commit). Isolation is disabled (`worktree.enabled: false`, `sandbox.enabled: false`); work is committed directly on main by the orchestrator after each `task-verifier PASS`.
- **Task-level / Slice-level:** permanent commands from `AGENTS.md` `## Checks` — `npm run check`, `npm test`. Run both for each task and at slice verification; slice verification additionally runs `git diff --check 95a57158e40ef33de2a414122c6b6833280612e9..HEAD` and the full pipeline.
- **Not applicable:** permanent opt-outs from `AGENTS.md`: install (`none — zero runtime dependencies`), single test (`none — use npm test`), lint/format (`none`), typecheck (`none`), build (`none`), integration/E2E (`none`), CI (`none`). No slice-specific opt-outs.
- **Slice exceptions:** none.
- **Expected Not verified:** live OpenCode V2 host command registration/list through `ctx.command.transform`, `/sowa-init` slash invocation and argument parsing, `ctx.session.prompt` admission and skill attachment materialization/loading/permission handling; local CLI binaries report V1 versions and no V2 host is confirmed in this environment. Automated tests mock the host boundaries; live-host verification remains manual and explicitly `Not verified`.

---

### Task 1: `sowa-init` command definition and registration helper

**Files:**
- Modify: `index.js`
- Test: `tests/commands/init-command.test.mjs`

**Interfaces:**
- Consumes: existing `isPlainObject`, `isNonEmptyString` helpers in `index.js`.
- Produces:
  - `export const SOWA_INIT_COMMAND_NAME = 'sowa-init';`
  - `export const SOWA_INIT_SKILL_ID = 'sowa-config';`
  - `export const SOWA_INIT_PROMPT = 'Help configure SOWA in this project by following the sowa-config skill workflow.';`
  - `export async function registerInitCommand(ctx, options = {})` -> `{ registered: boolean, dispose?: Function }`:
    - missing/non-function `ctx.command.transform` warns `[sowa] ctx.command.transform is unavailable; skipping sowa-init command registration` and returns `{ registered: false }` before checking the prompt API;
    - missing/non-function `ctx.session.prompt` warns `[sowa] ctx.session.prompt is unavailable; skipping sowa-init command registration` and returns `{ registered: false }` without calling `ctx.command.transform`;
    - registers command `{ name: 'sowa-init', description: 'Configure SOWA in this project using the sowa-config skill', execute }` through `draft.add`; missing/non-function `draft.add` warns `[sowa] command draft API unsupported; skipped "sowa-init"` and leaves `registered: false`; `draft.add` throwing logs error `[sowa] command "sowa-init" rejected by host, skipping:` and leaves `registered: false`; transform rejection propagates to caller;
    - `dispose` is normalized from a function transform result or an object with a `dispose()` method, like `registerSliceTools`;
    - `execute(input)` requires a plain-object input with non-empty string `sessionID`, else throws `Error('sowa-init requires a non-empty sessionID')`; re-checks callable `ctx.session.prompt` at execution time, else throws `Error('sowa-init requires ctx.session.prompt')`; reads `prompt = isPlainObject(input.prompt) ? input.prompt : {}`; copies `prompt.skills` when it is an array (no filtering/mutation) and appends `{ id: 'sowa-config' }` only when no entry satisfies `entry !== null && typeof entry === 'object' && entry.id === 'sowa-config'` (non-array uses `[{ id: 'sowa-config' }]`); calls `await ctx.session.prompt({ ...prompt, sessionID: input.sessionID, text: SOWA_INIT_PROMPT, skills, ...(input.delivery !== undefined ? { delivery: input.delivery } : {}) })` once; returns `undefined`; prompt rejections propagate unchanged; performs no session lookup or child-session check.

- [ ] **Step 1: Write failing helper tests**

Create `tests/commands/init-command.test.mjs` importing the exports above from `../../index.js`. Use a `makeLogger()` helper capturing `warnings` and `errors`, and a context helper that captures command definitions passed to `ctx.command.transform` through `draft.add`. Cover:

- constants equal `sowa-init`, `sowa-config`, and the exact fixed prompt string;
- `registerInitCommand` adds exactly one definition with name `sowa-init`, non-empty description, and callable `execute`; returns `registered: true` and normalizes disposal from a function result and from an object `dispose()` result;
- missing/non-function `ctx.command.transform` warns `[sowa] ctx.command.transform is unavailable; skipping sowa-init command registration`, returns `registered: false`, and does not require `session.prompt`;
- missing/non-function `ctx.session.prompt` warns `[sowa] ctx.session.prompt is unavailable; skipping sowa-init command registration`, returns `registered: false`, and never calls `ctx.command.transform`;
- draft without callable `add` warns `[sowa] command draft API unsupported; skipped "sowa-init"` with `registered: false`; draft `add` throwing logs `[sowa] command "sowa-init" rejected by host, skipping:` with the error and leaves `registered: false`; transform rejection rejects the returned promise;
- `execute` submits exactly one prompt with:
  - `sessionID`, fixed `text` (non-empty invocation `prompt.text` such as `'enable sandbox'` is absent from the submitted text), `skills: [{ id: 'other' }, { id: 'sowa-config' }]`, preserved `files` and `agents`, and `delivery: 'queue'`;
  - no `delivery` key when `input.delivery` is `undefined`;
  - no lookup of `ctx.session.get`/other session APIs (context only provides `session.prompt`);
- skills edge cases: non-array `prompt.skills` (`null`, string, object) yields `[{ id: 'sowa-config' }]`; array `[null, 'raw', { id: 'sowa-config', mention: { start: 0, end: 12, text: '@sowa-config' } }, 3]` is preserved entry-for-entry without duplicate or mutation (submitted array is a copy); an existing matching entry prevents appending;
- rejects with `sowa-init requires a non-empty sessionID` for missing/empty `sessionID` and non-object input; rejects with `sowa-init requires ctx.session.prompt` when the prompt function is removed after registration; propagates a rejected `ctx.session.prompt`.

Run: `npm test`
Expected: FAIL because the new exports and helper are missing.

- [ ] **Step 2: Implement constants and `registerInitCommand` in `index.js`**

Add the three exported constants and `registerInitCommand(ctx, options = {})` with the behavior and exact warning/error strings in Interfaces. Build the command definition and submit payload inside the helper. Use the existing `isPlainObject` and `isNonEmptyString` helpers; reuse the transform-result disposal normalization pattern from `registerSliceTools`.

- [ ] **Step 3: Run tests and checks**

Run: `npm test`
Expected: PASS.
Run: `npm run check`
Expected: PASS with existing `sowa check-contracts: ok` output.

- [ ] **Step 4: Commit**

```bash
git add index.js tests/commands/init-command.test.mjs
git commit -m "feat(plugin): add sowa-init command registration helper"
```

### Task 2: Register `/sowa-init` during plugin setup and document it

**Files:**
- Modify: `index.js`
- Modify: `tests/commands/init-command.test.mjs`
- Modify: `tests/compaction/plugin.test.mjs`
- Modify: `README.md`

**Interfaces:**
- Consumes: `SOWA_INIT_COMMAND_NAME`, `SOWA_INIT_SKILL_ID`, `SOWA_INIT_PROMPT`, and `registerInitCommand(ctx, { logger })` from Task 1; existing `setup(ctx, options)` flow and `skillRegistration` result.
- Produces:
  - `setup` registers `sowa-init` after skill registration when `Array.isArray(skillRegistration.registered) && skillRegistration.registered.includes('sowa-config')` by calling `registerInitCommand(ctx, { logger })` in an isolated `try/catch`; on rejection logs `[sowa] sowa-init command registration failed:` and continues other registrations; when `sowa-config` is not registered, logs `[sowa] sowa-config skill is unavailable; skipping sowa-init command registration` and skips registration;
  - setup cleanup disposes the command registration, catching synchronous throws and attaching a rejection handler for thenables with `[sowa] sowa-init command registration cleanup failed:`, without breaking remaining cleanup or producing unhandled rejections;
  - `tests/compaction/plugin.test.mjs` `createHarness` provides a mock `ctx.command.transform` (unless `options.noCommand`) that collects definitions into a returned `registeredCommands` array, and a test asserts `sowa-init` is registered in setup; existing harness warning expectations remain valid.

- [ ] **Step 1: Write failing setup integration tests**

Append to `tests/commands/init-command.test.mjs` setup tests using mock V2 contexts (`agent.transform`, `skill.transform`, `command.transform`, `tool.transform`, `session.hook/get/prompt`) and `t.after` cleanup:

- setup registers `sowa-init` when `sowa-config` skill is registered (default `skills/` fixture); invoking the captured command's `execute` submits the fixed prompt with `skills: [{ id: 'sowa-config' }]` and ignores invocation argument text;
- setup skips with warning `[sowa] sowa-config skill is unavailable; skipping sowa-init command registration` and does not call `ctx.command.transform` when skill API is unavailable or when a temp `skillsDir` contains no `sowa-config` skill (create/remove temp dir with `fs.mkdtempSync`/`t.after`);
- setup warns and skips the command when skill registration fails (skill transform rejects): logs `[sowa] skill registration failed:` plus the skip warning and still registers agents, tools, hooks;
- setup warns `[sowa] ctx.command.transform is unavailable; skipping sowa-init command registration` when the skill is registered but the command transform is absent; setup warns `[sowa] ctx.session.prompt is unavailable; skipping sowa-init command registration` when the skill and command transform exist but `session.prompt` is absent and does not call `ctx.command.transform`; other registrations continue in both cases;
- setup isolates command transform rejection: logs `[sowa] sowa-init command registration failed:` in errors and still registers agents, slice tools, `sowa_compact`, and hooks;
- setup cleanup disposes the command registration; sync-throwing dispose and async-rejecting dispose each log `[sowa] sowa-init command registration cleanup failed:` without throwing or causing an unhandled rejection (flush microtasks; track `process.on('unhandledRejection')`);
- README test: reads `README.md` and asserts it documents `/sowa-init`, `ctx.command.transform`, `sowa-init` no-arguments fixed-prompt behavior, `setup-time snapshot`, and `Not verified` live-host caveat.

Run: `npm test`
Expected: FAIL because setup does not register `sowa-init` and README lacks the documentation.

- [ ] **Step 2: Wire `sowa-init` into `setup` and update the compaction harness**

In `setup`, after the skills registration `try/catch` and before slice tool registration:

- declare `let initCommandRegistration = { registered: false };`;
- when `skillRegistration.registered` is an array containing `SOWA_INIT_SKILL_ID`, call `registerInitCommand(ctx, { logger })` inside `try/catch`, logging `[sowa] sowa-init command registration failed:` on error; otherwise warn `[sowa] sowa-config skill is unavailable; skipping sowa-init command registration` through `logger.warn?.`;
- in the returned cleanup function, add an isolated disposal for `initCommandRegistration` handling synchronous throws and rejected thenables with `[sowa] sowa-init command registration cleanup failed:`, continuing other cleanup;
- keep the V1 early return and existing registration order/cleanup behavior unchanged.

In `tests/compaction/plugin.test.mjs` `createHarness`, add `const registeredCommands = [];`, attach a `ctx.command` transform mock unless `options.noCommand` that calls `fn({ add: (definition) => registeredCommands.push(definition) })`, return `registeredCommands`, and add a test asserting setup registers `sowa-init` through the harness.

- [ ] **Step 3: Update `README.md`**

In `## Configuring a Project with the sowa-config Skill`, add a paragraph documenting that the plugin registers the argument-less `/sowa-init` slash command through `ctx.command.transform`; invoking it submits a fixed prompt with the `sowa-config` skill attached so the agent follows the skill's assessment, question, proposal, explicit-confirmation, write, and validation workflow; the command registers only when `sowa-config` was registered at setup (setup-time snapshot; later `ctx.skill.reload()` removal or redefinition does not unregister/re-gate it); it is allowed in any current session; missing command/prompt APIs warn and skip registration without breaking setup; live host command discovery, invocation, and skill attachment remain manual verification and `Not verified`. Keep existing README tokens intact (`sowa-config`, `config validate`, `ctx.skill.transform`, `explicit confirmation`, `Not verified`, etc.).

- [ ] **Step 4: Run tests and checks**

Run: `npm test`
Expected: PASS.
Run: `npm run check`
Expected: PASS with existing `sowa check-contracts: ok` output.

- [ ] **Step 5: Commit**

```bash
git add index.js tests/commands/init-command.test.mjs tests/compaction/plugin.test.mjs README.md
git commit -m "feat(plugin): register sowa-init slash command at setup"
```
