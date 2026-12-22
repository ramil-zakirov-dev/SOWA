# Derived Compose S2 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the per-slice derived compose file and managed local exclude entry survive the full slice lifecycle: resume with missing/stale derived files and port reallocation, close, abort, teardown, discard, closed-pending-teardown, crash recovery, and plugin/CLI invocation paths.

**Architecture:** `scripts/slice/lifecycle.mjs` gains a shared derived-compose ensure/refresh helper that re-analyzes the worktree original compose, validates sandbox `portMap`, ensures local exclude under the existing lock, and writes only missing/different derived content. Resume, close, abort, teardown, discard, and rollback call it before compose commands; cleanup is extended with idempotent ownership/exclude removal and per-phase cleanup checkpoints. Plugin/CLI paths remain unchanged and are exercised through existing injection hooks.

**Tech Stack:** Node.js >=20 ESM, zero runtime dependencies, `node:test`, `node:fs`, `node:path`, `node:child_process`, mocked WSL/Podman/portproxy/session boundaries.

**Spec:** `docs/superpowers/specs/2026-12-21-derived-compose-s2-design.md`
**Stage framing:** `docs/superpowers/stages/2026-12-21-derived-compose-framing.md`

## Global Constraints

- SOWA stays pure ESM JavaScript with zero runtime dependencies; Node.js `>=20`.
- Do not edit `AGENTS.md`, `package.json`, `.sowa/config.json`, `scripts/config.mjs`, `scripts/slice.mjs`, `index.js`, `agents/`, `rules/workflow.md`, `skills/`, or `README.md`.
- Preserve config schema, `sandbox.env` reserved keys, portproxy helper protocol, plugin tools, and `slice exec`.
- Do not change S1 public contracts in `scripts/slice/compose.mjs`, `scripts/slice/git.mjs`, or `scripts/slice/sandbox.mjs` unless a concrete S2 bug is found.
- Preserve lifecycle phase names, session-return ordering, merge guards, and worktree cleanliness gate predicates.
- All modified files are UTF-8 without BOM, LF, final newline.
- Spec/plan/stage documents remain untracked under `docs/`; task commits include only the files listed in each task.
- Code comments must not cite specs, plans, docs, ADRs, or checklists.
- Automated tests never invoke live WSL Podman/portproxy/host; live behavior remains expected `Not verified`.
- Never print or include `.env` values or secrets in error messages/details.
- `COMPOSE_PORTS_MISMATCH` and `COMPOSE_DERIVED_PATH_CONFLICT` propagate unchanged from every operation; other non-resume lifecycle ensure failures wrap as `COMPOSE_DERIVED_REGENERATION_FAILED` with operation context.

## Review Focus

1. Lost local exclude entry before close/reconcile/discard cleanliness gates: ensure/refresh runs before `getDirty` when sandbox is enabled, the gate predicate is unchanged, and real uncommitted changes still fail `WORKTREE_DIRTY` — covered in Task 2 and Task 3 tests.
2. Legacy detection: derivation is needed only when the sandbox record has `derivedComposeFile` or `requiresDerivation` is true; slice-record `derivedComposeFile` metadata alone does not force legacy records onto derived, and a legacy tokenized compose with a long literal `container_name` resumes via the original compose — covered in Task 1 tests.
3. Port validation and error contract: invalid/missing `portMap` and logical-port drift fail before mutation; mismatch/conflict codes propagate unwrapped for resume/close/abort/teardown/discard/rollback; other non-resume errors wrap as `COMPOSE_DERIVED_REGENERATION_FAILED` — covered in Task 1–4 tests.
4. Cleanup ownership/idempotency: cleanup tolerates a deleted sandbox record (`null`), removes only regular files owned by SOWA, leaves symlinks/directories untouched, preserves shared exclude entries, and keeps state in recovery phase when cleanup fails — covered in Task 2–4 tests.
5. Port reallocation and lifecycle refresh: fresh allocation after destroyed/absent sandbox changes host port env values only while derived content stays byte-identical; stale/missing derived is refreshed before every compose command and retained worktrees stay clean — covered in Task 1–4 tests.

## Verification Plan

- **Pipeline audit:** `READY (at 468ecbfce4f808c9c04a677afbdd89fad12507f0)`. Full audit re-run because `scripts/check-contracts.mjs` changed after prior audit-base; update mode `no changes`, `AGENTS.md` `## Checks` remains unchanged.
- **Slice base:** `468ecbfce4f808c9c04a677afbdd89fad12507f0` (current HEAD; parent of the Task 1 commit). Isolation is disabled (`.sowa/config.json` `worktree.enabled: false`, `sandbox.enabled: false`); work is committed directly on main by the orchestrator after each `task-verifier PASS`.
- **Task-level / Slice-level:** permanent commands from `AGENTS.md` `## Checks` — `npm run check`, `npm test`. Run both for each task and at slice verification; slice verification additionally runs `git diff --check 468ecbfce4f808c9c04a677afbdd89fad12507f0..HEAD` and the full permanent pipeline.
- **Not applicable:** permanent opt-outs from `AGENTS.md`: install (`none — zero runtime dependencies`), single test (`none — use npm test`), lint/format (`none`), typecheck (`none`), build (`none`), integration/E2E (`none`), CI (`none`).
- **Slice exceptions:** none.
- **Expected Not verified:** live WSL Podman/portproxy/session-move behavior with derived compose, real `podman compose` parsing/startup, and live OpenCode V2 host slice tool invocation. Automated tests mock these boundaries; report as `Not verified`, never `PASS`.

---

### Task 1: Shared derived lifecycle helper and resume regeneration/refresh/reallocation

**Files:**
- Modify: `scripts/slice/lifecycle.mjs`
- Modify: `tests/slice/lifecycle-ops.test.mjs`
- Create: `tests/slice/derived-lifecycle-harness.mjs`
- Modify: `tests/slice/cli.test.mjs`
- Modify: `tests/slice/plugin-slice.test.mjs`

**Interfaces:**
- Consumes: existing `ctx.compose.validateCompose`/`deriveCompose`, `ctx.git.isTrackedAtRef`/`isTrackedAtHead`/`ensureLocalExclude`/`removeLocalExclude`/`getDirty`, `withLocalExcludeLock`, `writeDerivedComposeFileExclusive`, `assertDerivedComposeResult`, `normalizeRepoRelPath`, `sameNormalizedRepoRel`, `isPathInsideRoot`, `updateSliceUnderLock`, `withResumeCheckpoint`.
- Produces internal helpers in `scripts/slice/lifecycle.mjs`:
  - `assertSandboxRecordPortMap(sandboxRecord, logicalPorts) -> void`: when `sandboxRecord` is an object, require plain-object `portMap` with canonical numeric keys `1..65535` and integer host values `1..65535` (`SANDBOX_INVALID_RECORD` for missing/non-object map, `SANDBOX_INVALID_PORT_MAP` for malformed key/value); compare sorted logical keys with `logicalPorts`, throwing `COMPOSE_PORTS_MISMATCH` with `{ recordedPorts, composePorts }` and the existing mismatch message shape.
  - `ensureDerivedComposeForLifecycle(ctx, { mainRoot, paths, sliceId, record, sandboxRecord, worktreePath, operation, projectName, onPrepared, onWritten }) -> Promise<{ used, derivedRel, content, changed, requiresDerivation, sandboxRecord }>`:
    - resolve compose file from `sandboxRecord.composeFile` else `record.config.sandbox.composeFile`/`compose_file`;
    - validate `sandboxRecord.derivedComposeFile` when present (canonical repo-relative path, else `COMPOSE_DERIVED_PATH_CONFLICT`);
    - run `validateCompose({ root: worktreePath, composeFile })` first and validate its result shape (`COMPOSE_INVALID_RESULT`);
    - `needsDerived = sandboxHasDerivedRecord || validation.requiresDerivation === true`; when false, validate `portMap` against `validation.logicalPorts` and return `{ used: false, derivedRel: null, content: null, changed: false, requiresDerivation: false, sandboxRecord }` without calling `deriveCompose` or creating file/exclude/record state;
    - when true, validate slice `record.derivedComposeFile` when present, run `deriveCompose({ root: worktreePath, composeFile, projectName: explicit projectName || composeProjectName(sliceId, mainRoot) })`, validate result/path inside worktree, compare recorded derived path (sandbox or slice) with computed `derivedRel` (`COMPOSE_DERIVED_PATH_CONFLICT` with expected/actual on mismatch), validate `portMap` against `derived.logicalPorts`;
    - reject tracked derived path via `isTrackedAtRef(mainRoot, record.branch, derivedRel)` when branch exists else `isTrackedAtHead(worktreePath, derivedRel)` (`COMPOSE_DERIVED_PATH_CONFLICT`);
    - inspect `derivedAbs` with `lstat`: absent ok; existing regular file ok only when SOWA-owned (recorded derived path, start/resume `derivedComposeWritten`, or sandbox record carries derived path); unowned regular file or non-regular entry -> `COMPOSE_DERIVED_PATH_CONFLICT`;
    - call `onPrepared({ derivedRel })` before exclude install;
    - under `withLocalExcludeLock` call `ensureLocalExclude(worktreePath, derivedRel)`;
    - write only when missing or content differs: exclusive `wx` write; identical content untouched; stale refresh unlinks then exclusive-writes, wrapping unlink and write failures in `COMPOSE_DERIVED_WRITE_FAILED` with `{ path, causeCode?, error }`;
    - check `getDirty(worktreePath)` does not report `derivedRel` else `COMPOSE_DERIVED_NOT_IGNORED`;
    - call `onWritten({ derivedRel, changed })`; return updated sandbox-record copy with canonical `derivedComposeFile` when `sandboxRecord` is an object.
  - `ensureDerivedComposeOrThrow(ctx, args)`: calls `ensureDerivedComposeForLifecycle`, rethrows `COMPOSE_PORTS_MISMATCH`/`COMPOSE_DERIVED_PATH_CONFLICT` unchanged, wraps other failures via `derivedLifecycleFailedError(sliceId, derivedRel, err, operation)` with code `COMPOSE_DERIVED_REGENERATION_FAILED`, details `{ sliceId, path, operation, causeCode?, error }`, and actionable message naming operation and `slice recover --slice <id>`.
  - `derivedLifecycleFailedError(sliceId, derivedRel, err, operation)`: shared error builder for rollback/close/abort/teardown/discard; rollback wording keeps `regenerate generated compose file ... during rollback` so S1 regexes pass.
- Resume changes:
  - `validateResumeSandboxPreflight` uses `assertSandboxRecordPortMap` and rejects a present `sandboxRecord.derivedComposeFile` that does not normalize to the computed `derivedRel` with `COMPOSE_DERIVED_PATH_CONFLICT` before mutation.
  - `ensureResumeStackLocked` removes the `COMPOSE_DERIVED_RECORD_MISSING` throw; runs the shared helper before destroyed sandbox cleanup/allocation/start/health with recorded `sandboxRecord.projectName` or computed project name; `onPrepared` updates slice record `derivedComposeFile` and sets `cleanup.resume.derivedComposePrepared: true`; `onWritten` sets `cleanup.resume.derivedComposeWritten: true`; updates an existing sandbox record with canonical `derivedComposeFile` and writes it before health/start; passes `derivedComposeFile` to `allocateSandbox` only when helper used derivation (legacy fresh allocation omits it).
- Test harness `tests/slice/derived-lifecycle-harness.mjs` exports:
  - `STANDARD_COMPOSE`, `DERIVED_BASENAME`, `SLICE_ID`;
  - `createFakeSession({ initialDirectory, onMove, onGetDirectory } = {})`;
  - `setupDerivedSliceFixture(t, { sliceId = SLICE_ID, composeText = STANDARD_COMPOSE, onVerifiedClosed = 'volumes', onFailed = 'volumes', withSession = false, extraCommit = true } = {}) -> Promise<fixture>`;
  - fixture fields: `{ repo, worktreePath, statePaths, stateHome, env, deps, sliceId, docs, sandboxCalls, portproxy, session, writeSnapshots, sliceTip, integrationBaseSha, derivedRel, derivedPath, readSliceRecord, readSandboxRecord, readAllocations, readExcludeText, writeWorktreeFile, commitWorktreeFile, exists, runGit }`;
  - setup creates temp git repo with `.gitignore` `.worktrees/`, `.sowa/config.json` (sandbox enabled, compose `docker-compose.yml`, health service `postgres`, env `PG_URL: postgresql://u:${PG_PASS}@{ip}:5432/db`, teardown options), compose, README; commits; starts slice through real `startSlice` with fake sandbox runtime delegating allocate/release to real sandbox module and recording start/wait/stop, fake portproxy, deterministic probe deps, optional fake session; adds `work.txt` commit when `extraCommit`.
- CLI/plugin resume tests use the harness with real lifecycle: CLI `slice resume --slice <id>` injected via `options.resumeSlice` delegating to real `resumeSlice({...request, deps: fixture.deps})`; plugin `sowa_slice_resume` registered with `deps { mainRoot, env, stateHome, lifecycleDeps: fixture.deps, sessionController: fixture.session }`.

- [ ] **Step 1: Add the shared test harness and failing resume tests**

Create `tests/slice/derived-lifecycle-harness.mjs` with the interface above.

Update/add tests in `tests/slice/lifecycle-ops.test.mjs`:
- Replace `resumeSlice fails closed with COMPOSE_DERIVED_RECORD_MISSING...` with `resumeSlice regenerates missing derived records and files for standard compose`: stopped, destroyed, absent (volumes abort), and container-name-only standard compose cases regenerate derived content, install exclude, persist slice/sandbox `derivedComposeFile` and `cleanup.resume.derivedComposePrepared/Written`, leave `getDirty` empty, and call start/health with the derived record (destroyed/absent allocate fresh; no `COMPOSE_DERIVED_RECORD_MISSING`).
- Add `resumeSlice fails closed before stack mutation on invalid portMap, logical-port drift, recorded path mismatch, tracked derived path, and unowned existing derived file`: invalid portMap variants -> `SANDBOX_INVALID_RECORD`/`SANDBOX_INVALID_PORT_MAP`; changed logical ports -> `COMPOSE_PORTS_MISMATCH` with no release/delete/allocate/start; derived path mismatch or force-added tracked derived commit -> `COMPOSE_DERIVED_PATH_CONFLICT`; unowned regular file at derived path -> `COMPOSE_DERIVED_PATH_CONFLICT`; destroyed record stays intact on failure.
- Add `resumeSlice refreshes stale and missing derived compose before health/start and repairs lost exclude`: running and stopped cases with corrupt derived content, deleted derived file, and removed managed exclude block; assert deterministic content restored, exclude entry present, worktree clean, health/start uses derived record.
- Add `resumeSlice after destroyed/absent sandbox reallocates host port values while derived content stays unchanged`: abort volumes with `onFailed: 'volumes'`, capture derived bytes, resume with sandbox allocate wrapper rejecting the old host port via `probePort` so new `portMap` values differ; assert derived bytes identical, start record has new `portMap` values, slice/sandbox derived path present.
- Add `resumeSlice wraps stale-refresh unlink failure as COMPOSE_DERIVED_WRITE_FAILED`: mock `fs.unlinkSync` to throw `EPERM` for the derived path during stale refresh; assert code/details and no stack calls.
- Add `resumeSlice keeps legacy tokenized compose with long literal container_name on the original path`: legacy tokenized compose with a long `container_name` (derived name would exceed 255), strip `derivedComposeFile` from sandbox record while slice record retains it, inject forbidden `deriveCompose`; resume succeeds via original compose with no derived field in start record.

Add failing integration tests:
- `tests/slice/cli.test.mjs`: `CLI slice resume regenerates a missing derived compose file through real lifecycle` (harness, abort volumes, delete derived file, invoke `runCli` with `resumeSlice` wrapper delegating to real lifecycle, assert exit 0, active phase, regenerated derived content, exclude entry, clean worktree, start record derived path).
- `tests/slice/plugin-slice.test.mjs`: `sowa_slice_resume regenerates derived compose through real lifecycle and confirms session move` (harness with session, abort volumes, delete derived file, register tool with `lifecycleDeps`/`sessionController`, execute with `{sliceId}` and `{sessionID: 'session-1'}`, assert active, derived file/exclude restored, worktree clean, session moved to worktree).

- [ ] **Step 2: Run `npm test`; verify the new/updated tests fail for the expected missing behavior.**

- [ ] **Step 3: Implement shared helper and resume changes in `scripts/slice/lifecycle.mjs`**

Add `assertSandboxRecordPortMap`, `ensureDerivedComposeForLifecycle`, `derivedLifecycleFailedError`, `ensureDerivedComposeOrThrow`; refactor `validateResumeSandboxPreflight` and `ensureResumeStackLocked` per Interfaces. Keep legacy path (`used: false`) free of derived file/exclude/record changes.

- [ ] **Step 4: Run `npm test` and `npm run check`; verify PASS.**

- [ ] **Step 5: Commit**

```bash
git add -- scripts/slice/lifecycle.mjs tests/slice/lifecycle-ops.test.mjs tests/slice/derived-lifecycle-harness.mjs tests/slice/cli.test.mjs tests/slice/plugin-slice.test.mjs
git commit -m "feat(slice): refresh and regenerate derived compose on resume"
```

---

### Task 2: Close repair/cleanup checkpoints, active-merge reconciliation, and cleanup helper ownership

**Files:**
- Modify: `scripts/slice/lifecycle.mjs`
- Modify: `tests/slice/lifecycle-close.test.mjs`
- Modify: `tests/slice/cli.test.mjs`
- Modify: `tests/slice/plugin-slice.test.mjs`

**Interfaces:**
- Consumes: `ensureDerivedComposeForLifecycle`, `ensureDerivedComposeOrThrow`, `derivedLifecycleFailedError`, `cleanupDerivedComposeExclude`, `withCloseCheckpoint`, `setCloseCheckpointLocked`, `updateSliceUnderLock`, `prepareActiveCloseLocked`, `advanceCleanupLocked`, `finalizeCloseRemovalLocked`, `reconcileActiveCompletedMergeLocked`, `runClosingFlow`, `teardownSlice` closed-pending volumes flow.
- Produces:
  - `cleanupDerivedComposeExclude(ctx, { mainRoot, paths, sliceId, record, sandboxRecord, worktreePath })`: accepts `sandboxRecord: null`; resolves `derivedRel` from slice record, then optional in-memory sandbox snapshot, then config `deriveComposePath` fallback only for exclude cleanup when `sandboxEnabled === true`; removes a file only when ownership is established by `record.cleanup.start.derivedComposeWritten === true`, `record.cleanup.resume.derivedComposeWritten === true`, or sandbox snapshot with valid `derivedComposeFile`; removes only `stat.isFile()` entries, leaves symlinks/directories untouched, tolerates `ENOENT`; removes exclude entry under `withLocalExcludeLock(mainRoot)` only when no other slice/sandbox record references the same normalized path; failures propagate.
  - `prepareActiveCloseLocked`: after record field validation and before worktree `getDirty`, when `record.sandboxEnabled === true` and worktree exists, call `ensureDerivedComposeOrThrow` with operation `'close'`, current sandbox record (or `null`), and `onPrepared` persisting slice `derivedComposeFile` if missing; persist updated sandbox record if derived field added. After running sandbox record/status validation and before `waitForHealth`/merge, call it again with the running sandbox record and use the updated record for health. Ensure failure leaves phase `active`, no merge, no stop.
  - `reconcileActiveCompletedMergeLocked`: after merge/slice checks and before worktree `getDirty`, when `current.sandboxEnabled === true` and worktree exists, call ensure with operation `'close'` (same persistence); ensure failure leaves phase `active` with no transition.
  - `advanceCleanupLocked`: before `stopSandbox` for volumes when status is not `destroyed`, and for containers when status is not `stopped`, call ensure with operation `'close'` and current sandbox record; persist updated sandbox record (`writeSandbox`) when derived field added; use updated record for `stopSandbox`; failure leaves closing phase/checkpoint for retry.
  - `finalizeCloseRemovalLocked`: when `cleanup.close.derivedComposeCleaned !== true`, after worktree removal call `cleanupDerivedComposeExclude` with `mainRoot`, current record, `sandboxRecord: ctx.state.readSandbox(paths, sliceId, null)` (may be `null`), and worktree path; then `setCloseCheckpointLocked(..., { derivedComposeCleaned: true })`; runs even when `worktreeRemoved` already checkpointed; skip cleanup only when checkpoint already true; then docs backup/state deletion.
  - Close containers/none preserve worktree/derived/exclude; closed-pending teardown `--volumes` uses the same close cleanup sequence and cleans derived/exclude.

- [ ] **Step 1: Add/update failing tests in `tests/slice/lifecycle-close.test.mjs`**

- Replace `closeSlice volumes fails closed when the derived compose file is missing at health check` with `closeSlice volumes regenerates a missing or stale derived compose file before health and stop`: delete/corrupt derived file, intercept health/stop to assert derived exists with deterministic content and stop uses derived `-f`; close deletes state and unshared exclude entry.
- Add `closeSlice fails closed with COMPOSE_DERIVED_REGENERATION_FAILED when the original compose is invalid before merge`: commit an unsupported/invalid compose on the slice branch, keep worktree/main clean; close fails with code, phase `active`, no merge, no stop, derived/exclude state untouched.
- Add `closeSlice fails closed with COMPOSE_PORTS_MISMATCH when logical ports drift before merge`: commit a compose with a different logical port set on the slice branch; close fails with `COMPOSE_PORTS_MISMATCH` (unwrapped), phase `active`, no merge/stop, derived/exclude state untouched.
- Add `closeSlice and reconcileClosing repair a lost exclude entry before the worktree cleanliness gate`: remove the managed exclude block while derived exists; close and active-merge reconciliation each succeed, restore exclude before `getDirty`, then clean it at finalize; real dirty worktree still fails `WORKTREE_DIRTY`.
- Add `closeSlice containers and none preserve derived compose and exclude in closed_pending_teardown`: assert derived file and exclude entry remain, worktree `getDirty` empty, and `closed_pending_teardown` retains worktree/records.
- Add `closeSlice finalize cleanup failure stays in closing_remove_worktree and retries idempotently`: inject `removeLocalExclude` failure once; close fails in `closing_remove_worktree` without `derivedComposeCleaned`, state not deleted; `reconcileClosing`/`recoverSlice` retry removes entry, sets checkpoint, deletes state; assert write snapshots contain checkpoint only after success.
- Add `closeSlice cleanup tolerates a null sandbox record and does not unlink a symlink at the derived path`: keep/extend existing close cleanup test asserting `sandboxRecord: null`; add case where `removeWorktree` is stubbed to leave worktree with a symlink at derived path (or directory) and assert cleanup removes exclude/state but leaves the symlink untouched; clean temp dir via test teardown.

Add failing integration tests:
- `tests/slice/cli.test.mjs`: `CLI slice close runs real lifecycle with derived compose and removes derived/exclude state` (harness, delete derived file before close, invoke `runCli` with `closeSlice` wrapper delegating to real lifecycle, assert exit 0, merged HEAD, state deleted, derived/exclude cleaned).
- `tests/slice/plugin-slice.test.mjs`: `sowa_slice_close runs real lifecycle with derived compose and confirms session return` (harness with session, delete derived file, register tool with `lifecycleDeps`/`sessionController`, execute close, assert deleted/merged, derived/exclude cleaned, session in main).

- [ ] **Step 2: Run `npm test`; verify the new/updated tests fail.**

- [ ] **Step 3: Implement cleanup helper and close/reconcile changes in `scripts/slice/lifecycle.mjs`**

Update `cleanupDerivedComposeExclude`, `prepareActiveCloseLocked`, `reconcileActiveCompletedMergeLocked`, `advanceCleanupLocked`, and `finalizeCloseRemovalLocked` per Interfaces. Keep tracked-derived merge guard and session-return ordering unchanged.

- [ ] **Step 4: Run `npm test` and `npm run check`; verify PASS.**

- [ ] **Step 5: Commit**

```bash
git add -- scripts/slice/lifecycle.mjs tests/slice/lifecycle-close.test.mjs tests/slice/cli.test.mjs tests/slice/plugin-slice.test.mjs
git commit -m "feat(slice): repair and clean derived compose across close"
```

---

### Task 3: Rollback and discard lifecycle repair, cleanup checkpoints, and recovery

**Files:**
- Modify: `scripts/slice/lifecycle.mjs`
- Modify: `tests/slice/lifecycle-start.test.mjs`
- Modify: `tests/slice/lifecycle-ops.test.mjs`
- Modify: `tests/slice/cli.test.mjs`
- Modify: `tests/slice/plugin-slice.test.mjs`

**Interfaces:**
- Consumes: `ensureDerivedComposeForLifecycle`, `ensureDerivedComposeOrThrow`, `derivedLifecycleFailedError`, `cleanupDerivedComposeExclude`, `updateSliceUnderLock`, `withRollbackCheckpoint`, `withDiscardCheckpoint`, `persistRollbackProgress`, `rollbackStartTransaction`, `runDiscardFlow`, `discardSlice`, `recoverSlice`, `recoverStartPhases`, `handleSessionBoundary`.
- Produces:
  - `ensureDerivedComposeForRollback(ctx, { mainRoot, paths, sliceId, record, sandboxRecord }) -> Promise<sandboxRecord>`: for a non-destroyed sandbox record calls `ensureDerivedComposeOrThrow` with operation `'rollback'`, recorded project name or computed, `onPrepared` persisting slice `derivedComposeFile` if missing, and `onWritten` no-op; persists updated sandbox record when derived field added and returns it; legacy (`used: false`) returns record unchanged; errors propagate per shared contract (`COMPOSE_PORTS_MISMATCH`/`COMPOSE_DERIVED_PATH_CONFLICT` direct, others `COMPOSE_DERIVED_REGENERATION_FAILED`).
  - `rollbackStartTransaction`: uses returned updated sandbox record for `stopSandbox`; after worktree removal/docs restore, when `cleanup.rollback.derivedComposeCleaned !== true`, runs cleanup with `mainRoot`, slice record, in-memory sandbox snapshot, worktree path; checkpoints `cleanup.rollback.derivedComposeCleaned: true` before slice state deletion; cleanup failure leaves `rolling_back` for retry.
  - `discardSlice`: before non-force `getDirty`, when `snapshot.sandboxEnabled === true` and worktree exists, call `ensureDerivedComposeOrThrow` under slice lock with operation `'discard'`, current record, sandbox record, and `onPrepared` persisting slice `derivedComposeFile` if missing; persist updated sandbox record if derived added; `getDirty` predicate unchanged.
  - `runDiscardFlow`: before `stopSandbox('volumes')` when sandbox record exists and status is not `destroyed`, call ensure with operation `'discard'` (same persistence), update record, use updated record for stop; checkpoint step `stop_sandbox` remains before ensure/stop. After worktree removal (including already-checkpointed `worktreeRemoved`), when `cleanup.discard.derivedComposeCleaned !== true`, checkpoint step `cleanup_derived`, run cleanup with `mainRoot`, slice record, in-memory sandbox snapshot, worktree path; checkpoint `cleanup.discard.derivedComposeCleaned: true`; then docs backup/state deletion. Failure leaves `discarding` with checkpoint for retry; shared exclude entries preserved.

- [ ] **Step 1: Add/update failing tests**

In `tests/slice/lifecycle-start.test.mjs`:
- Extend `startSlice rollback before down regenerates a missing derived compose file including starting stacks` with stale derived content and lost exclude cases; assert deterministic refresh, exclude restored, down uses derived path.
- Extend rollback regeneration failure test to assert non-mismatch failure stays `COMPOSE_DERIVED_REGENERATION_FAILED`; add cases for logical-port drift (`COMPOSE_PORTS_MISMATCH`) and tracked derived path (`COMPOSE_DERIVED_PATH_CONFLICT`) propagating unwrapped with phase `rolling_back` and no `down`.
- Add `rollback cleanup failure after worktree removal stays rolling_back and recoverStartPhases retries idempotently`: inject `removeLocalExclude` failure once; rollback fails after worktree removal, slice state remains `rolling_back` with no `derivedComposeCleaned`; retry via `recoverStartPhases` removes entry, checkpoints, deletes state; shared reference case keeps exclude entry.

In `tests/slice/lifecycle-ops.test.mjs`:
- Add `discardSlice repairs a lost exclude entry before the non-force cleanliness gate and still rejects real dirty worktrees`: remove exclude block; discard without force succeeds and removes derived/exclude/state; dirty extra file still fails `WORKTREE_DIRTY` with phase unchanged; `force: true` bypasses.
- Add `discardSlice regenerates missing/stale derived before down -v and fails closed on invalid original compose`: delete/corrupt derived; assert stop sees regenerated deterministic derived; for force discard with invalid committed compose, fail `COMPOSE_DERIVED_REGENERATION_FAILED` in `discarding` checkpoint with no stop; logical-port drift fails `COMPOSE_PORTS_MISMATCH` unwrapped with no stop; fix compose and retry `recoverSlice`/discard succeeds.
- Add `discardSlice cleanup failure after worktree removal stays discarding and retries idempotently`: inject `removeLocalExclude` failure once; state remains `discarding` without `derivedComposeCleaned`; retry `recoverSlice` (and `handleSessionBoundary` with main directory) cleans exclude, checkpoints, deletes state; already-checkpointed `worktreeRemoved` retry runs cleanup; shared exclude reference keeps entry.

Add failing integration tests:
- `tests/slice/cli.test.mjs`: `CLI slice discard and recover run real lifecycle and clean derived/exclude state` (harness, inject one cleanup failure then CLI recover or CLI discard --force; assert exit 0, state deleted, derived/exclude cleaned; maybe two cases).
- `tests/slice/plugin-slice.test.mjs`: `sowa_slice_discard and sowa_slice_recover run real lifecycle with derived compose cleanup` (harness with session; discard force returns deleted; recover case after injected cleanup failure finishes cleanup).

- [ ] **Step 2: Run `npm test`; verify the new/updated tests fail.**

- [ ] **Step 3: Implement rollback and discard changes in `scripts/slice/lifecycle.mjs`**

Update `ensureDerivedComposeForRollback`, `rollbackStartTransaction`, `discardSlice`, `runDiscardFlow` per Interfaces; preserve existing checkpoints and session-confirmation ordering.

- [ ] **Step 4: Run `npm test` and `npm run check`; verify PASS.**

- [ ] **Step 5: Commit**

```bash
git add -- scripts/slice/lifecycle.mjs tests/slice/lifecycle-start.test.mjs tests/slice/lifecycle-ops.test.mjs tests/slice/cli.test.mjs tests/slice/plugin-slice.test.mjs
git commit -m "feat(slice): repair and clean derived compose in rollback and discard"
```

---

### Task 4: Abort and teardown repair/preserve/cleanup and plugin/CLI parity

**Files:**
- Modify: `scripts/slice/lifecycle.mjs`
- Modify: `tests/slice/lifecycle-ops.test.mjs`
- Modify: `tests/slice/lifecycle-close.test.mjs`
- Modify: `tests/slice/cli.test.mjs`
- Modify: `tests/slice/plugin-slice.test.mjs`

**Interfaces:**
- Consumes: `ensureDerivedComposeForLifecycle`, `ensureDerivedComposeOrThrow`, `cleanupDerivedComposeExclude`, `withAbortCheckpoint`, `withTeardownCheckpoint`, `updateSliceUnderLock`, `runAbortFlow`, `abortSlice`, `teardownStackLocked`, `teardownSlice`, `runClosingFlow`, `recoverSlice`.
- Produces:
  - `runAbortFlow`: after session confirmation, for mode `volumes` when sandbox record exists and status is not `destroyed`, and for mode `containers` when status is not `stopped`, call ensure with operation `'abort'`, current record/sandbox record, `onPrepared` persisting slice `derivedComposeFile` if missing; persist updated sandbox record if derived added; use updated record for `stopSandbox`. Mode `none` makes no compose call. All modes retain worktree/slice/derived/exclude; ensure/stop failure leaves phase `aborted` with existing checkpoints and retries idempotently via repeated `abortSlice`.
  - `teardownStackLocked`: for `volumes` when sandbox record exists and status is not `destroyed`, and for `containers` when sandbox record exists and status is not `stopped`, call ensure with operation `'teardown'`, persist updated sandbox record, use updated record for `stopSandbox`; active/aborted teardown retains worktree/slice/derived/exclude (volumes still deletes sandbox record/allocation); closed-pending containers retains worktree/derived/exclude/records; closed-pending volumes uses close cleanup path to remove worktree/derived/unshared exclude/state. Failures leave current phase/checkpoint for retry via `teardownSlice`/`recoverSlice`.

- [ ] **Step 1: Add failing tests**

In `tests/slice/lifecycle-ops.test.mjs`:
- Add `abortSlice volumes and containers regenerate missing/stale derived before stop and preserve worktree/derived/exclude`: delete/corrupt derived for volumes/containers modes; assert stop sees regenerated derived; worktree retained with derived/exclude and `getDirty` empty; volumes deletes sandbox record/allocation; containers/none retain configured state.
- Add `abortSlice ensure/stop failure leaves aborted checkpoint and retries idempotently`: inject missing/invalid original compose or stop failure once; assert phase `aborted`, no completion checkpoint, derived/exclude preserved; restore and retry `abortSlice` succeeds; logical-port drift fails `COMPOSE_PORTS_MISMATCH` with no stop.

In `tests/slice/lifecycle-close.test.mjs`:
- Add `teardownSlice active/aborted volumes and containers regenerate derived before stop and preserve worktree/derived/exclude`: delete/corrupt derived; assert stop sees regenerated derived; worktree/derived/exclude preserved and clean; volumes removes sandbox record/allocation while slice/worktree/branch remain.
- Add `teardownSlice closed_pending_teardown containers preserves derived/exclude and volumes removes worktree/derived/unshared exclude idempotently`: closed-pending containers stop sees regenerated derived, keeps worktree/derived/exclude/clean; closed-pending volumes removes stack/worktree/branch/derived/exclude/state; cleanup failure leaves closing phase for retry via `teardownSlice`/`recoverSlice`; shared exclude reference preserved.
- Add `teardownSlice fails closed on invalid original compose and retries after restore`: commit invalid compose, teardown fails `COMPOSE_DERIVED_REGENERATION_FAILED` with phase/checkpoint preserved and no stop; logical-port drift fails `COMPOSE_PORTS_MISMATCH` unwrapped with no stop; restore compose, retry succeeds.

Add failing integration tests:
- `tests/slice/cli.test.mjs`: `CLI slice abort preserves derived state and CLI slice teardown --volumes cleans derived/exclude through real lifecycle` (harness; abort volumes case; close containers then teardown --volumes case; assert exit 0 and derived/exclude outcome).
- `tests/slice/plugin-slice.test.mjs`: `sowa_slice_abort runs real lifecycle with derived compose and preserves derived/exclude` (harness with session, delete derived file before abort volumes, register tool with `lifecycleDeps`/`sessionController`, execute abort, assert aborted phase, derived regenerated/preserved, exclude present, worktree clean, sandbox record deleted).

- [ ] **Step 2: Run `npm test`; verify the new/updated tests fail.**

- [ ] **Step 3: Implement abort and teardown changes in `scripts/slice/lifecycle.mjs`**

Update `runAbortFlow` and `teardownStackLocked` per Interfaces; keep existing checkpoint fields and session/session-return ordering unchanged.

- [ ] **Step 4: Run `npm test` and `npm run check`; verify PASS.**

- [ ] **Step 5: Commit**

```bash
git add -- scripts/slice/lifecycle.mjs tests/slice/lifecycle-ops.test.mjs tests/slice/lifecycle-close.test.mjs tests/slice/cli.test.mjs tests/slice/plugin-slice.test.mjs
git commit -m "feat(slice): preserve and clean derived compose in abort and teardown"
```
