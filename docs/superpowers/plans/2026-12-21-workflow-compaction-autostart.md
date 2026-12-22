# Workflow Compaction and Auto-Start Execution Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add configuration-driven gate compaction and opt-in automatic plan execution after successful plan-gate compaction to the SOWA OpenCode V2 plugin, working in git, non-git, isolated, and non-isolated repositories without changing default behavior.

**Architecture:** The shared repository config module owns the full strict `.sowa/config.json` schema including `compaction` and `execution` sections while keeping the slice config API and fail-closed behavior intact. Independent modules under `scripts/compaction/` resolve repository roots and policies, validate repository-relative plan paths, and implement an in-memory fail-closed pending/event controller. `index.js` registers the direct `sowa_compact` tool, a `prompt` cancellation hook, and a filtered event subscription returning a cleanup function. Workflow rules call the tool as the mode policy point; contracts and README document the configuration and repository-shape behavior.

**Tech Stack:** Node.js >=20 ESM, zero runtime dependencies, `node:test`, `node:fs`, `node:path`, OpenCode V2 plugin APIs (mocked in unit tests).

**Spec:** `docs/superpowers/specs/2026-12-21-workflow-compaction-autostart-design.md`

## Global Constraints

- SOWA stays pure ESM JavaScript with zero runtime dependencies; Node.js `>=20` (`package.json` `engines.node`).
- Do not add `.sowa/config.json` to the SOWA repository; that file is a consumer-repository format. SOWA itself keeps isolation and compaction disabled.
- Precondition for Task 1: the slice-isolation slice is closed and the working tree is clean (including its uncommitted plugin/workflow/contracts work). Do not start Task 1 while slice-isolation changes are uncommitted or its slice plan is unfinished.
- All new and modified files are UTF-8 without BOM, LF, final newline (`.gitattributes` `* text=auto eol=lf`).
- Code comments and identifiers must not cite specs, plans, docs, ADRs, or checklists; state only the runtime reason.
- Do not edit `AGENTS.md` or `package.json` scripts in this slice.
- Spec and plan documents remain untracked documents; task commits include only the files listed in each task.
- Automated tests never invoke a live OpenCode host, live event stream, live session move, or real timers for 15-minute expiry; inject clocks, policy resolvers, and fake host APIs. Tests that need a repository shape create temporary directories.
- Keep existing slice behavior, exports, and normalized config shapes unchanged; existing tests must continue to pass.
- Workflow text stays mode-independent and static; mode differences are returned only through the `sowa_compact` tool directive.

## Review Focus

1. Shared config validation preserves exact slice `SliceError` behavior, normalized `{worktree, sandbox}` / `{filePresent, worktree, sandbox}` shapes, and keeps the sandbox `${VAR}` preflight slice-only — covered in Task 1 tests.
2. Repository root resolution picks the nearest `.git` root (dir or worktree/submodule file) before considering `.sowa`, ignores nested stray `.sowa` inside git repos, and falls back to nearest `.sowa` only in non-git directories — covered in Task 2 tests.
3. Pending state machine fails closed on early/mismatched `started.inputID`, coalescing, second `started`, unexpected execution events, owner prompt admission, failures, expiry/eviction, late async resolution, and missing capabilities — covered in Task 3 tests.
4. `sowa_compact` is always registered as a direct tool, validates normalized repository-relative file-contained plan paths, returns the mode/gate directive without side effects in manual/off, and setup cleanup aborts the subscription and clears pending — covered in Task 4 tests.
5. Workflow rules put `sowa_slice_close` before `sowa_compact(slice_pass)`, keep same-turn execution prohibited, require `sowa_slice_start` before auto-started execution when isolation is enabled, and contract checks/README cover all modes and repository shapes — covered in Task 5 tests.

## Verification Plan

- **Pipeline audit:** `skipped (unchanged since 90e4594899c765dbc3915f7fdd8e0d4e8098bdfc)`. `AGENTS.md` `## Checks` already has Task-level and Slice-level sections; `git diff 90e4594899c765dbc3915f7fdd8e0d4e8098bdfc..HEAD --stat -- package.json .gitattributes AGENTS.md` is empty and the checks section was not edited.
- **Slice base:** the `HEAD` commit after the slice-isolation slice is closed and the working tree is clean, pinned as the parent of the Task 1 commit. Do not run Task 1 before that precondition holds.
- **Task-level / Slice-level:** permanent commands come from `AGENTS.md` `## Checks` — `npm run check`, `npm test`. Run both for each task and at slice verification; slice verification additionally runs `git diff --check <slice-base>..HEAD`.
- **Not applicable:** permanent opt-outs recorded in `AGENTS.md`: install (`none — zero runtime dependencies`), single test (`none — use npm test`), lint/format (`none`), typecheck (`none`), build (`none`), integration/E2E (`none`), CI (`none`).
- **Slice exceptions:** none.
- **Expected Not verified:** owner-approved option A — live OpenCode V2 host behavior: direct `sowa_compact` tool registration (`options.codemode: false`), `session.compaction.started.inputID` matching and coalescing behavior, event ordering after `session.execution.succeeded`, `ctx.session.prompt` injection starting a new turn after compaction, `session.location.directory` lookup on the live host, and slice session move during an auto-started turn. Unit tests mock these host boundaries; unavailable live prerequisites are reported `Not verified`, never `PASS`.

---

### Task 1: Shared config schema with compaction and execution sections

**Files:**
- Create: `scripts/config.mjs`
- Modify: `scripts/slice/config.mjs`
- Test: `tests/compaction/config.test.mjs`
- Existing tests that must remain unchanged and passing: `tests/slice/config.test.mjs`

**Interfaces:**
- Consumes: existing `.sowa/config.json` schema and error messages/codes from `scripts/slice/config.mjs`.
- Produces: `SowaConfigError` (`name='SowaConfigError'`, `code`, `details`); `DEFAULT_WORKTREE`, `DEFAULT_SANDBOX`, `DEFAULT_COMPACTION`, `DEFAULT_EXECUTION`; `parseTemplate(template, context)`; `validateSowaConfigObject(raw) -> {worktree, sandbox, compaction, execution}`; `loadSowaConfig(root) -> {filePresent, worktree, sandbox, compaction, execution}`. `scripts/slice/config.mjs` keeps `validateConfigObject(raw) -> {worktree, sandbox}`, `loadConfig(mainRoot, opts) -> {filePresent, worktree, sandbox}`, `renderEnv`, `canonicalSliceId`, `repoHash`, `composeProjectName`, mapping shared errors to `SliceError` with the same messages/codes.

- [ ] **Step 1: Write failing tests** in `tests/compaction/config.test.mjs`:
  - missing file: `loadSowaConfig` returns `filePresent:false`, existing worktree/sandbox defaults, `compaction:{mode:'manual', method:'host'}`, `execution:{autoStart:false}`;
  - valid file with `compaction:{mode:'auto', method:'host'}` and `execution:{auto_start:true}` normalizes to camelCase policy;
  - defaults for empty `{}` sections and partial sections;
  - rejects unknown keys in `compaction`/`execution`, invalid modes/methods, non-boolean `auto_start`, non-object sections; errors are `SowaConfigError` with a string code and actionable message;
  - rejects `execution.auto_start:true` unless `compaction.mode === 'auto'` (message mentions `auto_start`/`compaction.mode`);
  - parse errors and read errors map to `CONFIG_PARSE_ERROR` / `CONFIG_READ_FAILED` with existing message wording;
  - `loadSowaConfig` does not require sandbox `${VAR}` environment variables;
  - slice `loadConfig` with a valid `compaction`/`execution` section still returns only the exact `{filePresent, worktree, sandbox}` shape, still fails closed with `SliceError` when a sandbox `${VAR}` is missing, and still fails closed with `SliceError` when the `compaction`/`execution` section is invalid.
- [ ] **Step 2: Run `npm test`, verify the new tests fail.**
- [ ] **Step 3: Implement** `scripts/config.mjs` by moving the strict worktree/sandbox schema, template parsing, JSON read/parse, and defaults from `scripts/slice/config.mjs`; add validated `compaction` (`mode`: `manual|auto|off` default `manual`; `method`: `host` default `host`; unknown keys rejected) and `execution` (`auto_start` boolean default `false`; `true` requires `compaction.mode === 'auto'`); keep error messages/codes compatible. Update `scripts/slice/config.mjs` to delegate validation/loading through shared functions, map `SowaConfigError` to `SliceError`, run the existing sandbox env template preflight after loading, return the old shapes, and keep `renderEnv`/identity helpers working (map template errors to `SliceError`).
- [ ] **Step 4: Run `npm test` and `npm run check`; verify PASS** (including the unchanged `tests/slice/config.test.mjs`).
- [ ] **Step 5: Commit** — `git add scripts/config.mjs scripts/slice/config.mjs tests/compaction/config.test.mjs && git commit -m "feat(compaction): shared config schema for compaction and execution policy"`.

### Task 2: Repository root resolution, policy wrapper, and plan path validation

**Files:**
- Create: `scripts/compaction/root.mjs`
- Create: `scripts/compaction/policy.mjs`
- Create: `scripts/compaction/plan-path.mjs`
- Test: `tests/compaction/root.test.mjs`
- Test: `tests/compaction/policy.test.mjs`
- Test: `tests/compaction/plan-path.test.mjs`

**Interfaces:**
- Consumes: `loadSowaConfig` from `../config.mjs`; `node:fs`, `node:path`.
- Produces:
  - `root.mjs`: `resolveRepositoryRoot(startDir) -> absolute root`; `resolveSessionDirectory(ctx, sessionID) -> Promise<absolute directory>`; `resolveEventDirectory(event) -> absolute directory`.
  - `policy.mjs`: `DEFAULT_POLICY` (`{mode:'manual', method:'host', autoStart:false}`); `policyFromConfig(config) -> {mode, method, autoStart}`; `resolvePolicyForDirectory(directory, {logger}) -> {root, policy, fallback}` (never throws; resolution/config errors warn and return fallback manual defaults with `root:null` or resolved root as available; missing config returns defaults without warning).
  - `plan-path.mjs`: `normalizePlanPath(root, planPath) -> normalized POSIX repository-relative string` (throws `Error` with actionable message on invalid input/missing/non-regular/escaping file).
- [ ] **Step 1: Write failing tests** in the three test files using temporary directories:
  - `root.test.mjs`: git directory root with `.git` dir; worktree-like `.git` file root; nested `.sowa/config.json` inside a git repo is ignored in favor of the git root; non-git directory with `.sowa/config.json` in an ancestor resolves to nearest `.sowa` ancestor; no git/no `.sowa` resolves to start directory; non-existent/relative start directory throws; `resolveSessionDirectory` unwraps `{data: session}`, requires `session.id` match when present, reads `session.location.directory` (not top-level `directory`), rejects missing/malformed location and lookup errors; `resolveEventDirectory` reads `event.location.directory` and rejects missing/relative.
  - `policy.test.mjs`: missing config returns `manual/host/false` with no warning; valid config returns normalized policy; invalid JSON/schema/unknown key returns manual defaults with warning (`fallback:true`); config with `sandbox.enabled:true` and missing `${VAR}` still yields valid compaction policy; non-existent directory/root error returns fallback manual with warning; `policyFromConfig` maps sections.
  - `plan-path.test.mjs`: accepts `docs/superpowers/plans/foo.md`, normalizes backslashes and leading `./`; rejects empty/whitespace/NUL/absolute POSIX/Windows drive/UNC paths, `..` segments, nonexistent files, directories, and symlink files resolving outside root (skip symlink assertion only if platform cannot create symlinks; use file symlink where supported); path with spaces works.
- [ ] **Step 2: Run `npm test`, verify the new tests fail.**
- [ ] **Step 3: Implement** `root.mjs`: validate absolute existing directory; ascend two passes (first nearest ancestor containing `.git` as dir or file; only if none found, nearest ancestor containing regular `.sowa/config.json`; else start dir); session lookup validates `{data}` unwrap, error fields, identity, `session.location.directory`; event lookup validates `event.location.directory`. Implement `policy.mjs` non-throwing wrapper over `resolveRepositoryRoot`/`loadSowaConfig` with `[sowa]` warning on failure. Implement `plan-path.mjs`: normalize separators/segments without allowing absolute/`..`, resolve under root, check regular file and realpath containment, return POSIX relative path.
- [ ] **Step 4: Run `npm test` and `npm run check`; verify PASS.**
- [ ] **Step 5: Commit** — `git add scripts/compaction/root.mjs scripts/compaction/policy.mjs scripts/compaction/plan-path.mjs tests/compaction/root.test.mjs tests/compaction/policy.test.mjs tests/compaction/plan-path.test.mjs && git commit -m "feat(compaction): root resolution, policy wrapper, and plan path validation"`.

### Task 3: Pending gate state machine and event controller

**Files:**
- Create: `scripts/compaction/controller.mjs`
- Test: `tests/compaction/controller.test.mjs`

**Interfaces:**
- Consumes: `resolvePolicyForDirectory` from `./policy.mjs` as the default policy resolver; OpenCode session APIs injected through `ctx`.
- Produces: `COMPACTION_EVENT_TYPES = ['session.execution.started','session.execution.succeeded','session.execution.failed','session.execution.interrupted','session.compaction.started','session.compaction.ended','session.compaction.failed']`; `PENDING_MAX = 256`; `PENDING_TTL_MS = 15 * 60 * 1000`; `AUTO_EXECUTE_METADATA_SOURCE = 'sowa.auto_execute'`; `buildAutoExecutePrompt(planPath) -> string`; `createCompactionController({ctx, logger, now, ttlMs, maxEntries, resolvePolicy}) -> controller` with methods `setSubscriptionActive(active)`, `canAutomate()`, `registerGate({sessionID, gate, planPath})`, `cancelPending(sessionID, reason)`, `handleEvent(event)`, `inspect(sessionID)` (test/observability snapshot with `phase`, `gate`, `planPath`, `requestId`, `correlated` or `null`), `size()`, `dispose()`.
- [ ] **Step 1: Write failing tests** in `tests/compaction/controller.test.mjs` with a fake `ctx.session` (`compact` returning controlled promises/results, `prompt` spy), fake clock, and injected policy resolver:
  - `canAutomate()` false until subscription active and both compact/prompt exist; `registerGate` stores pending `awaiting_turn_end`, overwrites existing with warning; max 256 evicts oldest; TTL 15 minutes expires lazily on events/calls.
  - `session.execution.succeeded` re-reads policy from `event.location.directory`; when mode is not auto clears pending without calling `compact`; when auto calls `compact({sessionID})` and stores returned inbox item id as requestId; compact rejection clears pending with warning.
  - `started` after correlation: `started.data.inputID === requestId` moves to correlated; mismatched or missing inputID clears pending and warns; `started` arriving while `compact()` promise is unresolved is buffered and reconciled after resolve; second `started` while correlated clears pending and prevents injection.
  - correlated `compaction.ended` with gate `plan_ready`, policy `auto`, `autoStart:true` clears pending before calling `prompt` with exact `buildAutoExecutePrompt(planPath)` text, metadata `{source:'sowa.auto_execute', gate:'plan_ready', plan_path}`, `delivery:'steer'`, `resume:true`; duplicate ended cannot call prompt twice; `autoStart:false`, `slice_pass`, or config changed to manual/off does not prompt and clears pending.
  - `compaction.failed`, uncorrelated `ended`/`failed` in awaiting states, `execution.started/failed/interrupted` during pending, owner prompt `cancelPending`, config/session resolution failures on re-read all fail closed without prompt; late compact resolution after cancellation cannot resurrect pending; `prompt` rejection logs and does not retry; `dispose()` clears state.
  - Compaction events for another session and host auto-compaction while `awaiting_turn_end` are ignored.
- [ ] **Step 2: Run `npm test`, verify the new tests fail.**
- [ ] **Step 3: Implement** `controller.mjs` with the bounded/TTL Map, generation token per pending record, phases `awaiting_turn_end | requesting | awaiting_compaction | correlated`, early `started` buffer, strict correlation, fail-closed clearing, policy re-read via `event.location.directory`, prompt injection after clearing pending, warning logs without throwing, and `dispose` cleanup. Emit prompt text `"SOWA: context compaction completed. Execute the saved plan at <planPath> now, following the SOWA workflow rules."` via `buildAutoExecutePrompt`.
- [ ] **Step 4: Run `npm test` and `npm run check`; verify PASS.**
- [ ] **Step 5: Commit** — `git add scripts/compaction/controller.mjs tests/compaction/controller.test.mjs && git commit -m "feat(compaction): fail-closed pending gate controller and event correlation"`.

### Task 4: Plugin integration — tool, prompt hook, event subscription, cleanup

**Files:**
- Modify: `index.js`
- Create: `tests/compaction/plugin.test.mjs`
- Modify: `tests/plugin.test.mjs` (hook registration assertions for the added `prompt` hook)
- Modify any committed slice plugin test that asserts exact hook-name keys, keeping slice assertions intact.

**Interfaces:**
- Consumes: Tasks 1–3 modules: `resolveSessionDirectory`, `resolvePolicyForDirectory`, `normalizePlanPath`, `createCompactionController`, `COMPACTION_EVENT_TYPES`.
- Produces: `COMPACTION_TOOL_NAME = 'sowa_compact'`; `buildCompactionDirective({mode, gate, autoStart}) -> string`; `registerCompactionTool(ctx, options = {}) -> Promise<{registered: boolean, dispose?}>`; `startCompactionEvents(ctx, {controller, logger}) -> {stop(), active()}`; `setup` registers the tool, starts the event subscription, registers a separate `prompt` session hook that cancels pending for owner prompts (bootstrap hook stays only on `context`, `compaction`, `generate`), and returns a cleanup function that aborts the subscription and disposes pending state. `SESSION_HOOK_NAMES` stays the bootstrap hook names; prompt hook is registered separately.

- [ ] **Step 1: Write failing tests** in `tests/compaction/plugin.test.mjs` (and update `tests/plugin.test.mjs` hook assertion):
  - tool registration through `ctx.tool.transform` adds `sowa_compact` with `options:{codemode:false}`, input schema requiring `gate` enum `plan_ready|slice_pass` and optional `plan_path`, `additionalProperties:false`; missing `ctx.tool.transform` warns and setup still registers agents/hooks; V1-shaped ctx still silently ignored; setup returns a function.
  - tool execute: manual directive, off directive, auto `plan_ready` with `autoStart:false` directive, auto `plan_ready` with `autoStart:true` directive, auto `slice_pass` directive (assert directive keywords and that manual/off never record pending or call compact/prompt); child session directive with no pending; invalid gate/missing plan path error; auto mode invalid/nonexistent/escaping plan path throws actionable error without pending; auto mode with automation unavailable returns manual directive with warning; temp non-git repo with `.sowa/config.json` and temp git repo without config prove policy/root wiring for both shapes (tool returns manual for missing, uses config for non-git).
  - prompt hook: setup registers `'prompt'` separately; calling it cancels pending for the event's session ID; bootstrap hook is not registered as the prompt hook.
  - event subscription: `ctx.event.subscribe` called with `types` containing all `COMPACTION_EVENT_TYPES` and an `AbortSignal`; emitted events feed the controller (integration with temp repo config + mocked session APIs: `sowa_compact(plan_ready)` → `execution.succeeded` → `session.compact` returns id → started/ended → `session.prompt` called with auto-execute text/metadata/delivery/resume); cleanup function aborts the signal, stops the loop, and clears pending; missing `ctx.event.subscribe` warns and tool falls back to manual; subscription failure marks automation unavailable and clears pending.
  - in-flight slice workflow/scenarios not live-tested; unit-level assertions cover directive contents for isolation-compatible relative plan path.
- [ ] **Step 2: Run `npm test`, verify the new tests fail.**
- [ ] **Step 3: Implement** in `index.js`: helper extraction for session ID from tool context and prompt hook event (`event.sessionID` with safe fallback), tool definition/registration isolated like slice tools, direct directive builder, event loop with AbortController and error isolation, prompt hook registration isolated, controller/subscription cleanup returned from `setup`. Keep all existing exports, V1 ignore behavior, and registration failure isolation; adjust setup hook assertions only where the added prompt hook requires it.
- [ ] **Step 4: Run `npm test` and `npm run check`; verify PASS.**
- [ ] **Step 5: Commit** — `git add index.js tests/compaction/plugin.test.mjs tests/plugin.test.mjs <committed slice plugin test if modified> && git commit -m "feat(compaction): plugin tool, event subscription, prompt cancellation, and cleanup"`.

### Task 5: Workflow rules, contract guard, and README

**Files:**
- Modify: `rules/workflow.md`
- Modify: `scripts/check-contracts.mjs`
- Modify: `README.md`
- Create: `tests/compaction/contracts.test.mjs`

**Interfaces:**
- Consumes: workflow rule sections 5 and 6 and conditional isolation section established by the closed slice-isolation slice; `scripts/check-contracts.mjs` required-token validation.
- Produces: required workflow tokens including `sowa_compact`, `plan_ready`, `slice_pass`; README compaction/execution configuration and repository-shape documentation; contract test asserting workflow/README contracts via spawned `node scripts/check-contracts.mjs` and file assertions.

- [ ] **Step 1: Write failing tests** in `tests/compaction/contracts.test.mjs`: spawn `node scripts/check-contracts.mjs` expecting exit 0; assert `rules/workflow.md` contains `sowa_compact`, `plan_ready`, `slice_pass`, same-turn execution prohibition wording, `sowa_slice_close` before `sowa_compact` ordering in the slice-PASS gate section, and `sowa_slice_start` before task execution in the isolation-compatible auto-start instruction; assert `README.md` mentions `compaction.mode`, `manual`, `auto`, `off`, `compaction.method`, `execution.auto_start`, defaults, dependency `auto_start` requires `compaction.mode: auto`, host-owned method, non-git/isolation-disabled/isolation-enabled cases, and that plan approval/route override is removed only with `execution.auto_start: true`.
- [ ] **Step 2: Run `npm test`, verify the new tests fail.**
- [ ] **Step 3: Implement**:
  - `rules/workflow.md` section 5: after saving the plan call `sowa_compact` with gate `plan_ready` and the repository-relative plan path before the stop-gate report; report only plan path, task count, recommended route; follow the tool directive for mode/auto-start wording; never call `executing-plans`, `subagent-driven-development`, `plan-executor`, or `task-verifier` in that turn; when auto-start is enabled execution begins only in the plugin-injected next turn after compaction with route chosen by task count; owner route override remains when waiting for the owner.
  - `rules/workflow.md` section 6: after `slice-verifier PASS`, when worktree isolation is active call `sowa_slice_close` first and only after success call `sowa_compact` with gate `slice_pass`; close failure stops/escalates without scheduling compaction; without isolation call `sowa_compact` directly; follow directive; no automatic next slice. Update the conditional isolation text so an auto-started execution turn calls `sowa_slice_start` before executing tasks and uses the repository-relative plan path.
  - `scripts/check-contracts.mjs`: add the new required workflow tokens while keeping existing checks; keep the CLI contract (`node scripts/check-contracts.mjs` exit 0/1 output).
  - `README.md`: add a concise compaction/auto-start section with config JSON example, defaults, mode semantics, method host-only, dependency validation, direct tool behavior, repository-shape cases, slice close→compact ordering, removed approval/override only with `auto_start: true`, and live-host verification caveat.
- [ ] **Step 4: Run `npm test` and `npm run check`; verify PASS.**
- [ ] **Step 5: Commit** — `git add rules/workflow.md scripts/check-contracts.mjs README.md tests/compaction/contracts.test.mjs && git commit -m "docs(compaction): workflow gates, contracts, and configuration documentation"`.
