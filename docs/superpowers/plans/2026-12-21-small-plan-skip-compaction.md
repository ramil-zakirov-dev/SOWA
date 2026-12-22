# Small-Plan Compaction Skip Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Skip plan-gate compaction for 1-2 task plans while preserving the stop gate, auto-starting execution in the same session without compaction when enabled, and routing every task through `plan-executor` subagents.

**Architecture:** A small plan-content helper counts `^### Task \d+:` lines from the already validated repository-relative plan path. The compaction controller gains a `skipCompaction` pending flag and injects the auto-execute prompt directly on `session.execution.succeeded` when policy still enables it, without calling `session.compact`. `sowa_compact` remains the static policy point and returns skip-aware directives; workflow rules, README, and the `sowa-config` skill references document the behavior and contract tests guard it.

**Tech Stack:** Node.js >=20 ESM, zero runtime dependencies, `node:test`, `node:fs`, `node:path`, OpenCode V2 plugin APIs (mocked in unit tests).

**Spec:** `docs/superpowers/specs/2026-12-21-small-plan-skip-compaction-design.md`

## Global Constraints

- SOWA stays pure ESM JavaScript with zero runtime dependencies; Node.js `>=20` (`package.json` `engines.node`).
- Do not edit `AGENTS.md`, `package.json`, `.sowa/config.json`, `agents/`, `scripts/config.mjs`, or `scripts/slice/` files.
- All new and modified files are UTF-8 without BOM, LF, final newline (`.gitattributes` `* text=auto eol=lf`).
- Spec and plan documents remain untracked under `docs/`; task commits include only the files listed in each task.
- Code comments and identifiers must not cite specs, plans, docs, ADRs, or checklists; state only the runtime reason.
- Workflow text stays static and mode-independent; no config key names or mode names in `rules/workflow.md` sections 5-7.
- The small-plan threshold is fixed at exactly 1 or 2 tasks; no new `.sowa/config.json` keys or CLI commands.
- The skip path reuses the existing `canAutomate()` predicate (active subscription, `ctx.session.compact`, `ctx.session.prompt`), even though it never calls `compact`.
- Automated tests never invoke a live OpenCode host; live host behavior is manual verification and expected `Not verified`.
- Keep all existing slice, compaction, skill, and contract behavior passing; only the intentional assertion updates listed in tasks are allowed.

## Review Focus

1. Task counting edge cases: CRLF plans, leading-space headings, 0 or 3+ tasks, duplicate task numbers, and read failures must not skip compaction; read failure logs a warning and uses the normal path — covered in Task 1 tests and Task 3 tool path.
2. Skip decision snapshot: editing the plan after `sowa_compact` returns must not change the pending skip decision; duplicate `session.execution.succeeded`, owner prompts, and execution failures must not duplicate or resurrect injection — covered in Task 2 tests.
3. Policy reload at turn end: `auto`/`autoStart` changes between tool call and `session.execution.succeeded` must be re-read; `autoStart: false` clears without prompt; changing to `true` before the turn ends injects; changing away from `auto` clears — covered in Task 2 and Task 3 tests.
4. Capability fail-closed: missing subscription, `compact`, or `prompt` must return the manual-like no-compaction directive with a warning and record no pending gate; controller clears pending without injection — covered in Task 2 and Task 3 tests.
5. Contract drift: workflow rules, README, and both `sowa-config` skill references must not claim `manual` always asks for manual compaction, `auto` always compacts, or 1-2 tasks execute inline; `check-contracts` catches missing reference tokens — covered in Task 4 tests.

## Verification Plan

- **Pipeline audit:** `skipped (unchanged since 90e4594899c765dbc3915f7fdd8e0d4e8098bdfc)`. `AGENTS.md` `## Checks` has Task-level and Slice-level sections; `git diff 90e4594899c765dbc3915f7fdd8e0d4e8098bdfc..HEAD --stat -- AGENTS.md package.json .gitattributes` is empty and the checks section was not edited; no other pipeline manifests or configs were added.
- **Slice base:** `05895e4e198a7325e5036c6c22eb6efad38fd284` (current HEAD; parent of the Task 1 commit). Isolation is disabled (`worktree.enabled: false`, `sandbox.enabled: false`); work is committed directly on main by the orchestrator after each `task-verifier PASS`.
- **Task-level / Slice-level:** permanent commands from `AGENTS.md` `## Checks` — `npm run check`, `npm test`. Run both for each task and at slice verification; slice verification additionally runs `git diff --check 05895e4e198a7325e5036c6c22eb6efad38fd284..HEAD` and the full pipeline.
- **Not applicable:** permanent opt-outs from `AGENTS.md`: install (`none — zero runtime dependencies`), single test (`none — use npm test`), lint/format (`none`), typecheck (`none`), build (`none`), integration/E2E (`none`), CI (`none`).
- **Slice exceptions:** none.
- **Expected Not verified:** live OpenCode V2 host behavior for skip-compaction auto-start prompt injection starting a new turn without compaction, direct tool registration, and event ordering. Automated tests mock these host boundaries; unavailable live prerequisites are reported `Not verified`, never `PASS`.

---

### Task 1: Plan task counting helper

**Files:**
- Create: `scripts/compaction/plan-tasks.mjs`
- Test: `tests/compaction/plan-tasks.test.mjs`

**Interfaces:**
- Produces:
  - `SMALL_PLAN_MAX_TASKS = 2`;
  - `countPlanTasks(root, planPath) -> number | null`: validates non-empty string arguments (throws `Error` otherwise), reads `<root>/<planPath>` as UTF-8, counts matches of `/^### Task \d+:/gm`, returns `null` on any read error;
  - `shouldSkipPlanCompaction(taskCount) -> boolean`: `true` only when `Number.isInteger(taskCount) && taskCount >= 1 && taskCount <= SMALL_PLAN_MAX_TASKS`.

- [ ] **Step 1: Write failing tests** in `tests/compaction/plan-tasks.test.mjs` using temporary directories (`fs.mkdtempSync`, `t.after` cleanup):
  - `countPlanTasks` counts `### Task 1: A` as 1, two headings as 2, three as 3, and content without headings as 0;
  - CRLF plan content counts headings; `### Task 12: X` counts; indented `  ### Task 1: X` does not count; `### Task` without a number/colon does not count;
  - nonexistent plan path and unreadable/non-file path return `null`;
  - empty `root` or `planPath` throws;
  - `shouldSkipPlanCompaction` is `true` for `1` and `2`, and `false` for `0`, `3`, `4`, `null`, `undefined`, `'1'`, `1.5`;
  - `SMALL_PLAN_MAX_TASKS === 2`.
- [ ] **Step 2: Run `npm test`; verify the new tests fail** (module missing).
- [ ] **Step 3: Implement** `scripts/compaction/plan-tasks.mjs` with the exact exports and regex above. Resolve the path with `path.resolve(root, ...planPath.split('/'))`; catch `fs.readFileSync` errors and return `null`.
- [ ] **Step 4: Run `npm test` and `npm run check`; verify PASS.**
- [ ] **Step 5: Commit** — `git add scripts/compaction/plan-tasks.mjs tests/compaction/plan-tasks.test.mjs && git commit -m "feat(compaction): count plan tasks for small-plan skip"`.

### Task 2: Controller skip-compaction path and prompt

**Files:**
- Modify: `scripts/compaction/controller.mjs`
- Modify: `tests/compaction/controller.test.mjs`

**Interfaces:**
- Consumes: existing `createCompactionController`, `registerGate`, `handleExecutionSucceeded`, `handleCompactionEnded`, `canAutomate`, `submitPrompt`.
- Produces:
  - `buildAutoExecutePrompt(planPath, { compactionSkipped = false } = {}) -> string`: default output stays `SOWA: context compaction completed. Execute the saved plan at ${planPath} now, following the SOWA workflow rules.`; with `compactionSkipped: true` returns `SOWA: context compaction was skipped for this small plan. Execute the saved plan at ${planPath} now, following the SOWA workflow rules.`; non-empty plan path validation unchanged.
  - `registerGate({ sessionID, gate, planPath, stageId, sliceId, nextSliceId, skipCompaction })`: `skipCompaction` may be `undefined` or boolean (otherwise throw `/skipCompaction.*boolean/`); `skipCompaction: true` with gate `slice_pass` throws `/skipCompaction.*slice_pass/`; stored record has `skipCompaction: gate === 'plan_ready' && skipCompaction === true`.
  - `inspect(sessionID)` snapshot adds `skipCompaction: boolean` (false for existing/normal gates).

- [ ] **Step 1: Write failing tests** in `tests/compaction/controller.test.mjs`:
  - Prompt builder: default exact text unchanged; `{ compactionSkipped: true }` exact new text; empty plan path still throws.
  - `registerGate`: update existing `deepEqual` snapshot expectations to include `skipCompaction: false`; add `skipCompaction: true` plan gate snapshot; invalid non-boolean throws; `slice_pass` with `skipCompaction: true` throws.
  - Skip auto-start: policy `{ mode: 'auto', method: 'host', autoStart: true }`, `setSubscriptionActive(true)`, `registerGate({ sessionID: 'session-1', gate: 'plan_ready', planPath: PLAN_PATH, skipCompaction: true })`, emit `session.execution.succeeded`, flush; assert `compactCalls.length === 0`, `promptCalls.length === 1`, exact payload `{ sessionID: 'session-1', text: buildAutoExecutePrompt(PLAN_PATH, { compactionSkipped: true }), metadata: { source: AUTO_EXECUTE_METADATA_SOURCE, gate: 'plan_ready', plan_path: PLAN_PATH }, delivery: 'steer', resume: true }`, `inspect('session-1') === null`, `snapshotsAtPrompt` `[null]`, no warnings.
  - Policy re-read: `auto` + `autoStart: false` clears with no compact/prompt; policy changed to `manual` or `off` clears with no compact/prompt; policy changed from `autoStart: false` to `true` before `succeeded` injects once; policy changed from `true` to `false` before `succeeded` does not inject.
  - Capability/policy failures: `canAutomate()` false (e.g., `ctx.session.compact` omitted or subscription inactive) clears pending with warning and no compact/prompt; policy resolver throwing clears with warning and no prompt; prompt rejection logs warning and does not retry.
  - Single-shot/cancellation: duplicate `session.execution.succeeded` produces one prompt; `cancelPending` (owner prompt path) before `succeeded` prevents prompt; `session.execution.failed`/`interrupted` before `succeeded` prevents prompt; `session.execution.succeeded` in a non-`awaiting_turn_end` phase still cancels fail-closed.
  - Existing compacted-path tests remain passing with the updated snapshot field.
- [ ] **Step 2: Run `npm test`; verify the new tests fail.**
- [ ] **Step 3: Implement** in `scripts/compaction/controller.mjs`:
  - Add `skipCompaction` validation/storage/snapshot as specified.
  - In `handleExecutionSucceeded`, when `record.skipCompaction === true`, re-read policy with the existing generation guard; on `mode === 'auto'`, `autoStart === true`, `canAutomate()`, and non-empty `planPath`, clear pending and submit one payload using `buildAutoExecutePrompt(planPath, { compactionSkipped: true })`, the existing metadata shape, `delivery: 'steer'`, `resume: true`, and the existing failure warning; on `autoStart !== true`, non-auto policy, or missing capabilities/plan path, clear with the specified warning/no warning and never call `compact`. Keep the normal path unchanged.
- [ ] **Step 4: Run `npm test` and `npm run check`; verify PASS.**
- [ ] **Step 5: Commit** — `git add scripts/compaction/controller.mjs tests/compaction/controller.test.mjs && git commit -m "feat(compaction): skip compaction auto-start in controller"`.

### Task 3: Plugin tool directives and task counting integration

**Files:**
- Modify: `index.js`
- Modify: `tests/compaction/plugin.test.mjs`

**Interfaces:**
- Consumes: `countPlanTasks`, `shouldSkipPlanCompaction` from `./scripts/compaction/plan-tasks.mjs`; controller `registerGate` `skipCompaction` field and skip prompt behavior from Task 2.
- Produces:
  - `buildCompactionDirective({ mode, gate, autoStart, skipCompaction, stageId, sliceId, nextSliceId } = {})` with `skipCompaction` default `false`; for `gate === 'plan_ready'` and `skipCompaction === true` returns these exact texts:
    - `manual`: `Compaction is skipped for this 1-2 task plan: stop the current turn now, report the saved plan path, task count, and route, and wait for the owner's next message to start execution.`
    - `off`: unchanged `Compaction mode is off: proceed without mentioning compaction; finish the gate report, end the turn, and wait for the owner's next message.`
    - `auto` + `autoStart: false`: `Compaction is skipped for this 1-2 task plan: stop now, produce only the stop-gate report, end the turn, and wait for the owner's next instruction; no execution will start automatically.`
    - `auto` + `autoStart: true`: `Compaction is skipped for this 1-2 task plan with automatic execution enabled: SOWA will start execution automatically in a new turn after this turn completes. In this turn only produce the stop-gate report and do not start execution now.`
  - `sowa_compact` for `plan_ready` counts tasks from the normalized plan path; `skipCompaction` is `true` only for count 1 or 2, `false` for 0/3+/`null` (read failure warns with `[sowa]` and keeps normal compaction path); passes `skipCompaction` to every plan-gate directive return and to `controller.registerGate` in `auto` mode; `manual`/`off` and capability fallback return skip-aware directives without recording pending; `slice_pass` unchanged.

- [ ] **Step 1: Write failing tests** in `tests/compaction/plugin.test.mjs`:
  - Extend `createHarness` with `planContent` option (write `options.planContent` when provided, otherwise existing `# plan\n`) and optional `omitCompact`/`omitPrompt` context flags for capability tests.
  - `buildCompactionDirective`: assert exact skip texts above for `manual`, `off`, `auto`/`autoStart:false`, `auto`/`autoStart:true`; assert non-skip `manual`, `off`, `auto` directives and `slice_pass` directives unchanged.
  - Tool integration with temp repos and plans: 1 task + `manual` returns manual skip directive, records no pending, `succeeded` causes no compact/prompt; 2 tasks + `off` returns off directive, no pending, no compact/prompt; 1 task + `auto`/`autoStart:false` returns auto skip-false directive, and after rewriting config to `auto_start:true` before `succeeded` injects the skipped prompt once without `compact` (proves pending recorded); 2 tasks + `auto`/`autoStart:true` injects skipped prompt once on `succeeded` with `compactCalls.length === 0`; 3 tasks + `auto`/`autoStart:true` returns normal auto directive and follows the existing `compact`/`started`/`ended` path with the compacted prompt; 0 tasks (`# plan\n`) keeps the normal path.
  - Capabilities: `auto`/`autoStart:true` + 1 task with `noEvent` or `omitCompact` returns the manual skip directive, warns, records no pending, and injects/compacts nothing.
  - Prompt cancellation: after `sowa_compact` skip gate, calling the registered `prompt` hook for the owner cancels pending and prevents injection on `succeeded`.
- [ ] **Step 2: Run `npm test`; verify the new tests fail.**
- [ ] **Step 3: Implement** in `index.js`:
  - Import `countPlanTasks`/`shouldSkipPlanCompaction`.
  - Update `buildCompactionDirective` with the skip variants; keep existing validation and non-skip texts.
  - In the tool executor, after `normalizePlanPath` succeeds for `plan_ready`, compute `skipCompaction`: call `countPlanTasks(resolved.root, normalizedPlanPath)`; if `null`, `warnCompaction` and keep `false`; otherwise `shouldSkipPlanCompaction(count)`. Pass `skipCompaction` into directive builders and `registerGate` (plan_ready only).
- [ ] **Step 4: Run `npm test` and `npm run check`; verify PASS.**
- [ ] **Step 5: Commit** — `git add index.js tests/compaction/plugin.test.mjs && git commit -m "feat(compaction): skip plan-gate compaction for 1-2 task plans"`.

### Task 4: Workflow rules, documentation, and skill contracts

**Files:**
- Modify: `rules/workflow.md`
- Modify: `README.md`
- Modify: `skills/sowa-config/references/schema.md`
- Modify: `skills/sowa-config/references/assessment.md`
- Modify: `scripts/check-contracts.mjs`
- Modify: `tests/compaction/contracts.test.mjs`
- Modify: `tests/skills/contracts.test.mjs`

**Interfaces:**
- Consumes: workflow sections 5-7, README compaction section, `sowa-config` references, and existing `checkContracts`/CLI contract.
- Produces:
  - `rules/workflow.md` section 5 still calls `sowa_compact(plan_ready)` before the report, forbids same-turn execution, reports plan path/task count/route, routes every task to `plan-executor` (no 1-2 inline route), and states skip-compaction auto-start starts in a plugin-injected new turn in the same session; section 6 defaults to `plan-executor` per task and keeps inline only for an explicit owner route override; section 7 covers auto-start turns whether compaction ran or was skipped; sections 5-7 remain static/mode-independent.
  - `README.md` documents: `For a 1-2 task plan, plan-gate compaction is skipped.`, task counting `^### Task \d+:`, fail-safe fallback for 0/3+/read failure, skip directives and pending `skipCompaction`, auto-start without compaction, mode behavior, `canAutomate()` requirement, `The default execution route is \`plan-executor\` per task for every plan size.`, no task-count route selection, and the live-host caveat.
  - `skills/sowa-config/references/schema.md` and `assessment.md` contain `1-2 task plan` and `compaction is skipped` and describe updated `manual`/`auto`/`auto_start` behavior, including prompt injection after skipped compaction and route override pause removal.
  - `scripts/check-contracts.mjs` adds `SKILL_REFERENCE_REQUIRED_TOKENS = { 'references/schema.md': ['1-2 task plan', 'compaction is skipped'], 'references/assessment.md': ['1-2 task plan', 'compaction is skipped'] }`, checks it in the existing `SKILL_REFERENCE_FILES` loop, and reports `skills/sowa-config/<ref>: missing required token "${token}"` when absent.

- [ ] **Step 1: Write/update failing contract tests:**
  - In `tests/compaction/contracts.test.mjs`: update section 5 assertions to require `compaction is skipped for a 1-2 task plan`, `plan-executor`, `plugin-injected new turn`, `same session`, and no `inline` route; keep existing stop-gate prohibitions, order, and mode-independence checks; update section 6 assertions for default `plan-executor` plus owner-override inline; add README assertions for the exact sentences in Interfaces (`1-2 task plan`, `^### Task \d+:`, `plan-executor`, fail-safe, without compaction, skip pending, live-host caveat).
  - In `tests/skills/contracts.test.mjs`: add a test that `checkContracts` reports missing required reference tokens for each token in `SKILL_REFERENCE_REQUIRED_TOKENS` using `replaceSkillToken` and asserting the error includes the reference path, `missing required token`, and the token.
- [ ] **Step 2: Run `npm test`; verify the new/updated contract tests fail.**
- [ ] **Step 3: Implement the documentation and contract guard changes:**
  - Update `rules/workflow.md` section 5 with: call `sowa_compact` with `plan_ready` and repository-relative plan path; follow directive for compaction/report/start timing including `compaction is skipped for a 1-2 task plan`; report only saved plan path, task count, and route; count `^### Task \d+:`; route every task to `plan-executor`; skip auto-start starts only in plugin-injected new turn in same session, otherwise wait for owner; keep exact prohibition sentence and same-turn invariant; remove task-count route selection and 1-2 inline route.
  - Update section 6: default `plan-executor` per task for every size; inline only on explicit owner route override; keep `task-verifier` per task and `slice-verifier` final; keep no mode names/automatic wording.
  - Update section 7 step 1: auto-start turn calls `sowa_slice_start` with repository-relative spec and plan paths before any task whether compaction ran or was skipped.
  - Update `README.md` compaction/auto-start, direct tool behavior, route/approval pause, repository shapes, and live-host caveat sections with the required statements; remove stale claims that 1-2 tasks run inline or that `auto` always compacts every plan.
  - Update both `sowa-config` reference files with the required tokens and updated mode/auto-start semantics.
  - Add `SKILL_REFERENCE_REQUIRED_TOKENS` and its loop in `scripts/check-contracts.mjs`; keep existing token and hygiene checks intact.
- [ ] **Step 4: Run `npm test` and `npm run check`; verify PASS.**
- [ ] **Step 5: Commit** — `git add rules/workflow.md README.md skills/sowa-config/references/schema.md skills/sowa-config/references/assessment.md scripts/check-contracts.mjs tests/compaction/contracts.test.mjs tests/skills/contracts.test.mjs && git commit -m "docs(compaction): document small-plan skip and subagent route"`.
