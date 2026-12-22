# Slice-PASS Next-Slice Compaction and Brainstorming Transition Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make `sowa_compact` gate `slice_pass` conditional on a next slice in the current stage, carry stage/slice context into pending gates, and after automatic compaction inject one prompt that starts brainstorming and deep exploration of the next slice.

**Architecture:** Extend the direct `sowa_compact` tool with `stage_id`/`slice_id`/`next_slice_id` for `slice_pass`, reuse the repository-relative file containment validator for `docs/superpowers/stages/<stage_id>-framing.md`, and update the compaction controller to store slice context, hold pending records in a `finalizing` phase during asynchronous policy re-read, and inject one next-slice brainstorming prompt after correlated `slice_pass` compaction. Rewrite workflow section 6 to branch on next-slice availability while keeping `sowa_slice_close` unconditional when isolation is active, and update contract checks, README, and tests.

**Tech Stack:** Node.js >=20 ESM, `node:test`, `node:fs`, `node:path`, OpenCode V2.3.2 plugin contracts (mocked in unit tests).

**Spec:** `docs/superpowers/specs/2026-12-21-slice-pass-next-slice-transition-design.md`

## Global Constraints

- SOWA stays pure ESM JavaScript with zero runtime dependencies; Node.js `>=20` (`package.json` `engines.node`).
- Do not edit `AGENTS.md`, `package.json`, `.sowa/config.json`, slice lifecycle/state/CLI/sandbox/portproxy modules, or `agents/slice-verifier.md`.
- `execution.auto_start` remains `plan_ready`-only; `slice_pass` post-compaction prompt injection depends only on current `compaction.mode: "auto"`.
- `rules/workflow.md` stays static and config-independent: no `compaction.mode`/`execution.auto_start` tokens; section 6 contains no `manual`/`auto`/`off` mode names or automatic-prompt mechanics and only follows the returned directive.
- `sowa_slice_close` runs unconditionally after `slice-verifier PASS` when worktree isolation is active, before any next-slice branch or `sowa_compact` call; close failure stops and escalates without scheduling compaction in both branches.
- Repository-relative file validation for stage framing must reuse the existing containment/realpath rules from `scripts/compaction/plan-path.mjs`; do not add a second divergent path validator.
- Stage/slice/next-slice ids use the exact charset `^[A-Za-z0-9][A-Za-z0-9._-]*$`, are used verbatim, and `next_slice_id !== slice_id`; cross-gate fields are rejected as errors without pending state.
- The plugin tool itself never requests compaction or injects prompts; only the controller acts after a correlated `session.compaction.ended`.
- All new and modified files are UTF-8 without BOM, LF, final newline (`.gitattributes` `* text=auto eol=lf`).
- Code comments and identifiers must not cite specs, plans, docs, ADRs, or checklists; state only the runtime reason.
- Spec and plan documents remain untracked under `docs/`; task commits include only the files listed in each task.
- Automated tests never invoke a live OpenCode host; inject mocks and temporary directories. Live-host checks remain manual and may be recorded as expected `Not verified`.
- Keep all existing slice, lifecycle, guard, CLI, compaction, and contract tests passing (updating assertions where this slice intentionally changes snapshot/directive/workflow contracts).

## Review Focus

1. `sowa_compact` `slice_pass` validation order: missing/invalid ids reject before session/child/policy work; cross-gate fields reject; missing/escaping framing file rejects when root exists; policy/root fallback returns the manual directive with transition context and no pending — covered in Task 1 tests.
2. `buildCompactionDirective` requires slice context for `slice_pass`, emits the exact transition sentence in manual/off/auto, and preserves `plan_ready` texts; `buildNextSlicePrompt` and its metadata constant are exact — covered in Task 1 and Task 2 tests.
3. Pending records and snapshots expose `stageId`/`sliceId`/`nextSliceId` (`null` when not applicable); `registerGate` rejects missing `slice_pass` context — covered in Task 2 tests.
4. During asynchronous policy re-read in `finalizing`, owner prompts, duplicate `ended`, execution/compaction failures, cleanup, and policy read failures invalidate the record and prevent late injection; `slice_pass` auto injection is independent of `execution.auto_start` and fires exactly once — covered in Task 2 tests.
5. `rules/workflow.md` section 6 keeps unconditional isolation close ordering, branches on next slice/no next slice/ambiguous framing without calling `sowa_compact` when no transition applies, remains mode-independent, and README/contract guard reflect the contract — covered in Task 3 tests.

## Verification Plan

- **Pipeline audit:** `skipped (unchanged since 90e4594899c765dbc3915f7fdd8e0d4e8098bdfc)`. `AGENTS.md` has Task-level/Slice-level sections; `git diff 90e4594899c765dbc3915f7fdd8e0d4e8098bdfc..HEAD --stat -- AGENTS.md package.json .gitattributes` is empty and the checks section was not edited.
- **Slice base:** `79be987d07687912362da0817d6047cb12c04cbb` (current HEAD; parent of the Task 1 commit). Isolation is disabled (`worktree.enabled: false`, `sandbox.enabled: false`); work is committed directly on main by the orchestrator after each `task-verifier PASS`.
- **Task-level / Slice-level:** permanent commands from `AGENTS.md` `## Checks` — `npm run check`, `npm test`. Run both for each task and at slice verification; slice verification additionally runs `git diff --check 79be987d..HEAD` and the full pipeline.
- **Not applicable:** permanent opt-outs from `AGENTS.md`: install (`none — zero runtime dependencies`), single test (`none — use npm test`), lint/format (`none`), typecheck (`none`), build (`none`), integration/E2E (`none`), CI (`none`).
- **Slice exceptions:** none.
- **Expected Not verified:** live OpenCode V2 host behavior for the new `sowa_compact` tool fields, correlated `slice_pass` compaction prompt injection, and workflow bootstrap re-injection on the injected next-slice turn is manual verification and not covered by automated tests; automated tests mock the host. The orchestrator may perform a disposable live smoke if available; otherwise this remains an explicit expected `Not verified` item per approved spec acceptance criterion 9.

---

### Task 1: `sowa_compact` slice context, validation, and directives

**Files:**
- Modify: `scripts/compaction/plan-path.mjs`
- Modify: `index.js`
- Test: `tests/compaction/plan-path.test.mjs`
- Test: `tests/compaction/plugin.test.mjs`

**Interfaces:**
- Consumes: existing `normalizePlanPath` behavior and `createCompactionController.registerGate` call site in `index.js`.
- Produces:
  - `normalizeRepositoryFilePath(root, filePath, label = 'File path')` exported from `scripts/compaction/plan-path.mjs`; existing `normalizePlanPath(root, planPath)` delegates with label `'Plan path'` and keeps its current validation messages/behavior.
  - `buildCompactionDirective({ mode, gate, autoStart, stageId, sliceId, nextSliceId } = {})` exported from `index.js`; for `gate === 'slice_pass'` requires all three id options as non-empty single-line strings (throws otherwise) and emits:
    - transition sentence `Slice <sliceId> completed successfully in stage <stageId>; next is brainstorming and deep exploration of slice <nextSliceId>.`
    - `manual`: transition + existing manual directive sentence.
    - `off`: transition + existing off directive sentence.
    - `auto`: transition + `Compaction mode is auto: SOWA will compact context automatically after this turn and then start a new turn to brainstorm and deeply explore next slice <nextSliceId>. Stop now: produce only the slice completion report, do not start brainstorming or any execution in this turn, and wait.`
    - `plan_ready` directive strings remain exactly as before.
  - `sowa_compact` input schema adds optional strings `stage_id`, `slice_id`, `next_slice_id`; `gate` remains required; `plan_path` optional schema string. Executor validates after gate check and before session/child/policy:
    - `slice_pass`: rejects present `plan_path`; requires `stage_id`, `slice_id`, `next_slice_id` matching `/^[A-Za-z0-9][A-Za-z0-9._-]*$/`, values used verbatim, `next_slice_id !== slice_id`; errors actionable and no pending.
    - `plan_ready`: rejects present `stage_id`/`slice_id`/`next_slice_id`; requires `plan_path` as before.
  - `slice_pass` with resolved root validates `docs/superpowers/stages/<stage_id>-framing.md` through `normalizeRepositoryFilePath(root, relPath, 'Stage framing path')`; error wrapped as `sowa_compact rejected stage_id: ...` with no pending. Policy/root fallback returns manual directive with transition context and no pending without framing-file check.

- [ ] **Step 1: Write failing tests**

In `tests/compaction/plan-path.test.mjs`, import `normalizeRepositoryFilePath` and add a test proving it uses the same repository-relative rules with a custom label (valid nested file; missing file, directory, `../` and absolute path rejections include the custom label).

In `tests/compaction/plugin.test.mjs`:
- Update imports to include `buildCompactionDirective` already present and add slice helpers. Add `const STAGE_ID = 'stage-1'; const SLICE_ID = 'S1'; const NEXT_SLICE_ID = 'S2';` and helper `writeStageFraming(root, stageId = STAGE_ID)` writing `docs/superpowers/stages/${stageId}-framing.md` with `# Stage Framing: demo\n`.
- Extend the tool registration schema test to assert `input.properties.stage_id`, `slice_id`, and `next_slice_id` exist as string properties while `required` stays `['gate']` and `additionalProperties` stays false.
- Update `buildCompactionDirective returns mode and gate specific directives` with valid slice ids for the `slice_pass` case and assert the exact transition sentence and per-mode text; add `assert.throws` when `slice_pass` is called without `stageId`/`sliceId`/`nextSliceId`; keep all `plan_ready` assertions intact.
- Update `sowa_compact auto slice_pass records pending and returns non-execution directive` to create a repo with `.sowa/config.json` `{ compaction: { mode: 'auto' } }` and a stage framing file, call `h.execute({ gate: 'slice_pass', stage_id: STAGE_ID, slice_id: SLICE_ID, next_slice_id: NEXT_SLICE_ID })`, assert the transition sentence, automatic compaction/new brainstorming turn text, no compact/prompt calls yet, and after `session.execution.succeeded` one `compact` call.
- Add tests for:
  - `slice_pass` missing/invalid ids (`undefined`, blank, spaces, `../x`, `S/1`, `stage_id: 'a:b'`), equal `slice_id`/`next_slice_id`, and `plan_path` present with `slice_pass`: all reject with actionable error and no pending state (emit `execution.succeeded` and assert no compact/prompt); prove validation precedes session/policy work by using a harness with failing session lookup/config and asserting the id error is returned instead of a manual directive.
  - `plan_ready` with any of `stage_id`/`slice_id`/`next_slice_id` rejects without pending.
  - `slice_pass` valid ids with missing, directory, or symlink-escaping framing file rejects without pending (use `fs.symlinkSync` with existing test skip pattern for symlink privileges).
  - `slice_pass` valid ids with incomplete session lookup/policy config fallback returns a manual directive containing the transition sentence, warns, records no pending, and does not attempt framing-file validation.
  - `manual` and `off` modes with valid framing file return directives containing the exact transition sentence and record no pending; `auto` with `execution.auto_start: false` still returns auto slice_pass directive and records pending.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test`
Expected: FAIL on the new `plan-path` helper export and new/updated `slice_pass` schema/directive tests.

- [ ] **Step 3: Implement shared validation and tool contract**

In `scripts/compaction/plan-path.mjs`, parameterize the existing validation logic as `normalizeRepositoryFilePath(root, filePath, label = 'File path')` using `label` in all path-specific error messages; keep `normalizePlanPath(root, planPath)` returning `normalizeRepositoryFilePath(root, planPath, 'Plan path')`.

In `index.js`:
- Add `SLICE_LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/` and a helper `readSliceContext(input, toolName)` that validates/rejects cross-gate `plan_path`, requires the three id fields as strings matching the pattern, checks `next_slice_id !== slice_id`, and returns `{ stageId, sliceId, nextSliceId }` verbatim. For `plan_ready`, reject present stage fields before reading `plan_path`.
- Import `normalizeRepositoryFilePath` from `./scripts/compaction/plan-path.mjs` (keep `normalizePlanPath`).
- In `createCompactionToolDefinition.execute`: compute `sliceContext` for `slice_pass` immediately after gate validation; pass `sliceContext` fields to all `buildCompactionDirective` calls (fallback/manual/off/auto); after resolved root is available for `slice_pass`, validate `docs/superpowers/stages/${stageId}-framing.md` with `normalizeRepositoryFilePath(..., 'Stage framing path')` and wrap errors as `sowa_compact rejected stage_id: ...`; for `auto`, pass `{ stageId, sliceId, nextSliceId }` into `controller.registerGate` alongside `{ sessionID, gate }`; do not change `plan_ready` behavior.
- Update the input schema properties/descriptions for the three new fields.

- [ ] **Step 4: Run tests and checks**

Run: `npm test`
Expected: PASS.
Run: `npm run check`
Expected: `sowa check-contracts: ok (6 agents, workflow.md)`.

- [ ] **Step 5: Commit**

```bash
git add scripts/compaction/plan-path.mjs index.js tests/compaction/plan-path.test.mjs tests/compaction/plugin.test.mjs
git commit -m "feat(compaction): require slice context for slice-pass compaction"
```

### Task 2: Pending gate context, finalizing phase, and next-slice prompt injection

**Files:**
- Modify: `scripts/compaction/controller.mjs`
- Test: `tests/compaction/controller.test.mjs`
- Test: `tests/compaction/plugin.test.mjs`

**Interfaces:**
- Consumes: Task 1 `registerGate({ sessionID, gate, planPath?, stageId?, sliceId?, nextSliceId? })` call from `sowa_compact`, `buildCompactionDirective` behavior, and existing controller event/correlation flow.
- Produces:
  - `NEXT_SLICE_BRAINSTORM_METADATA_SOURCE = 'sowa.next_slice_brainstorm'` exported from `scripts/compaction/controller.mjs`.
  - `buildNextSlicePrompt({ stageId, sliceId, nextSliceId } = {})` exported from `scripts/compaction/controller.mjs`; throws when any field is missing/non-string/empty; returns exactly:
    `SOWA: slice ${sliceId} completed successfully in stage ${stageId}. Begin brainstorming and deep exploration of next slice ${nextSliceId} from docs/superpowers/stages/${stageId}-framing.md, following the SOWA workflow rules.`
  - `registerGate` for `gate: 'slice_pass'` requires non-empty `stageId`, `sliceId`, `nextSliceId` and stores them; `plan_ready` requires `planPath`; irrelevant fields are `null`. Record snapshot is exactly:
    `{ phase, gate, planPath, stageId, sliceId, nextSliceId, requestId, correlated }`
    where `correlated` is `record.phase === 'correlated' || record.phase === 'finalizing'`.
  - On correlated `session.compaction.ended`, record moves to `phase: 'finalizing'` with a fresh generation token and stays in `pending` while policy is re-read. Duplicate `ended` in `finalizing` is ignored. Owner prompt/cancel/cleanup, `session.execution.started|failed|interrupted`, `session.compaction.failed`, and failed policy reads clear/invalidate the record, preventing late injection.
  - After current policy re-read in `finalizing`: `auto` + `slice_pass` with stored context injects exactly one `ctx.session.prompt({ sessionID, text: buildNextSlicePrompt({ stageId, sliceId, nextSliceId }), metadata: { source: NEXT_SLICE_BRAINSTORM_METADATA_SOURCE, gate: 'slice_pass', stage_id: stageId, slice_id: sliceId, next_slice_id: nextSliceId }, delivery: 'steer', resume: true })` independently of `execution.auto_start`; `auto` + `plan_ready` requires `autoStart: true` as before; record is deleted/invalidated immediately before the prompt call; prompt rejection warns and never retries; non-auto/absent policy clears with no prompt.

- [ ] **Step 1: Write failing tests**

In `tests/compaction/controller.test.mjs`:
- Import `NEXT_SLICE_BRAINSTORM_METADATA_SOURCE` and `buildNextSlicePrompt`; extend the exports test to assert the constant value and exact prompt text for `{ stageId: 'stage-1', sliceId: 'S1', nextSliceId: 'S2' }` plus missing-field throws.
- Update helpers `registerPending`/`toCorrelated` to pass slice context when gate is `slice_pass` (defaults `stageId: 'stage-1', sliceId: 'S1', nextSliceId: 'S2'`), and update every exact snapshot expectation for `plan_ready` to include `stageId: null, sliceId: null, nextSliceId: null`.
- Update `registerGate stores awaiting_turn_end entries...` to assert the expanded snapshot shape for both gates, `slice_pass` with context, and `registerGate({ sessionID, gate: 'slice_pass' })` without context throws.
- Update `ended does not prompt when autoStart is false, gate is slice_pass, or mode changed`: keep no-prompt assertions for `plan_ready` with `autoStart: false` and for changed `manual`/`off`; replace the old `slice_pass` no-prompt case with an auto `slice_pass` prompt assertion (both `autoStart: false` and `true` inject identically), exact metadata/text/delivery/resume, one prompt, pending cleared before prompt (`snapshotsAtPrompt` `[null]`), and duplicate `ended` cannot inject again.
- Add tests for `finalizing`:
  - asynchronous policy read with missing event `location` and deferred `ctx.session.get`; owner `cancelPending`/prompt hook during the wait invalidates the record and resolving the deferred session yields zero prompts;
  - duplicate `session.compaction.ended` while `finalizing` is ignored and a single prompt is injected after policy resolves;
  - `session.execution.failed` or `session.execution.started` during `finalizing` clears pending and late policy resolution cannot inject;
  - policy change to `manual`/`off` during async re-read clears record with no prompt;
  - `dispose()`/subscription deactivation during `finalizing` clears the record and a late policy resolution cannot inject;
  - prompt rejection in `finalizing` warns once, pending stays cleared, duplicate ended cannot retry.
- In `tests/compaction/plugin.test.mjs`, add an end-to-end auto `slice_pass` test using a temp repo with config `{ compaction: { mode: 'auto' } }` (omit `execution.auto_start` or set false) and a stage framing file: execute with the three slice fields, emit `session.execution.succeeded`, emit `compaction.started` with matching `requestId`, emit `compaction.ended`, assert exactly one `promptCalls[0]` equals the exact `{ sessionID, text: buildNextSlicePrompt(...), metadata: { source: NEXT_SLICE_BRAINSTORM_METADATA_SOURCE, gate: 'slice_pass', stage_id: 'stage-1', slice_id: 'S1', next_slice_id: 'S2' }, delivery: 'steer', resume: true }`, and duplicate `ended` does not add a second prompt.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test`
Expected: FAIL on missing controller exports, snapshot shape mismatches, missing `slice_pass` injection, and new finalizing tests.

- [ ] **Step 3: Implement controller changes**

In `scripts/compaction/controller.mjs`:
- Add `NEXT_SLICE_BRAINSTORM_METADATA_SOURCE` and `buildNextSlicePrompt`.
- Extend `snapshot` and `registerGate` for the new fields and validation; reject missing `slice_pass` context.
- Add `finalizing` handling in `handleCompactionEnded`: move correlated record to `finalizing` with a new generation, keep it pending during policy resolution, ignore duplicate `ended`, clear/invalidate on cancellation/cancel events/policy failure, and only inject once after confirming the record is still current, deleting/invalidating immediately before `ctx.session.prompt`.
- Handle `slice_pass` prompt injection with exact metadata/text/delivery/resume independent of `policy.autoStart`; preserve `plan_ready` auto-execute path requiring `autoStart === true`; preserve warnings, no retry, TTL/bounds, correlation, and fail-closed behavior.

- [ ] **Step 4: Run tests and checks**

Run: `npm test`
Expected: PASS.
Run: `npm run check`
Expected: `sowa check-contracts: ok (6 agents, workflow.md)`.

- [ ] **Step 5: Commit**

```bash
git add scripts/compaction/controller.mjs tests/compaction/controller.test.mjs tests/compaction/plugin.test.mjs
git commit -m "feat(compaction): inject next-slice brainstorming after slice-pass compaction"
```

### Task 3: Workflow rules, contract guard, and documentation

**Files:**
- Modify: `rules/workflow.md`
- Modify: `scripts/check-contracts.mjs`
- Modify: `README.md`
- Test: `tests/compaction/contracts.test.mjs`

**Interfaces:**
- Consumes: implemented `sowa_compact` `slice_pass` fields and directive/prompt behavior from Tasks 1–2.
- Produces:
  - `rules/workflow.md` section 6 rewritten to:
    1. call `sowa_slice_close` unconditionally after `slice-verifier PASS` when worktree isolation is active; close failure stops/escalates without scheduling compaction;
    2. after successful close (or without isolation) check `docs/superpowers/stages/<stage-id>-framing.md`: no next slice / no stage framing / ambiguous Slice Map → do not call `sowa_compact`, report and wait for owner; next slice exists → call `sowa_compact` with gate `slice_pass`, `stage_id`, `slice_id`, `next_slice_id` and follow the returned directive.
    Section 6 must remain mode/config-independent: no `compaction.mode`, `execution.auto_start`, `manual`/`auto`/`off` mode names, or automatic-prompt mechanics; it tells the model to follow the directive.
  - `scripts/check-contracts.mjs` `WORKFLOW_COMPACTION_TOKENS` adds `'stage_id'`, `'slice_id'`, `'next_slice_id'`, and `'docs/superpowers/stages/'` while keeping existing tokens and hygiene checks.
  - `README.md` documents conditional `slice_pass` fields/invocation, no compaction/prompt for last slice/no stage/ambiguous framing, unconditional `sowa_slice_close` before the branch and close-failure escalation, automatic slice_pass compaction plus next-slice brainstorming prompt independent of `execution.auto_start`, and keeps existing documented config/behavior/live-host caveat phrases.

- [ ] **Step 1: Write failing contract and documentation tests**

In `tests/compaction/contracts.test.mjs`:
- Update `workflow rules include compaction gate tokens and stop-gate prohibitions`:
  - keep required tokens `sowa_compact`, `plan_ready`, `slice_pass`;
  - assert section 6 contains the next-slice branch, `stage_id`, `slice_id`, `next_slice_id`, `docs/superpowers/stages/`, `sowa_slice_close` before `sowa_compact`, `without scheduling compaction`, and the no-next-slice instruction not to call `sowa_compact`;
  - assert section 6 has no config field names or mode names (`!/compaction\.mode|execution\.auto_start/`, `!/\b(manual|auto|off)\b/i`, and `!/automatic/i`) while keeping section 5 stop-gate assertions;
  - remove the obsolete `/never starts a next slice or automatic execution/` expectation.
- Extend `checkContracts requires compaction workflow tokens in a fixture root` loop to cover `stage_id`, `slice_id`, `next_slice_id`, and `docs/superpowers/stages/` (or add a parallel fixture test) expecting missing-token errors.
- Update README assertions in `README documents compaction and execution configuration and repository shapes` to assert the new conditional `slice_pass`/next-slice/no-next-slice/unconditional-close/automatic-prompt documentation and keep existing required tokens/phrases (including the `sowa_slice_close` before `sowa_compact` sentence, defaults, dependency, host-owned method, repository shapes, live-host caveat, and "never requests compaction or starts execution itself").

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test`
Expected: FAIL on missing workflow section 6 tokens/ordering/mode-independence, missing check-contracts tokens, and README documentation assertions.

- [ ] **Step 3: Implement workflow, contract guard, and README updates**

Rewrite `rules/workflow.md` section 6 as specified above, leaving sections 1–5 and 7 substantive rules intact. Update `scripts/check-contracts.mjs` token list and `README.md` sections on compaction/direct tool behavior/repository shapes/isolation ordering; preserve all existing required documentation phrases and configuration semantics.

- [ ] **Step 4: Run tests and checks**

Run: `npm run check`
Expected: `sowa check-contracts: ok (6 agents, workflow.md)`.
Run: `npm test`
Expected: PASS.
Run: `git diff --check`
Expected: clean (no whitespace errors).

- [ ] **Step 5: Commit**

```bash
git add rules/workflow.md scripts/check-contracts.mjs README.md tests/compaction/contracts.test.mjs
git commit -m "docs(compaction): conditional slice-pass gate and next-slice workflow"
```
