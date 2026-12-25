# Locked Worktree Directory Removal Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** On Windows, let slice close/recovery finish when Git has already deregistered a worktree and only an empty locked directory remains, while failing closed with actionable guidance for any non-deferrable removal failure.

**Architecture:** `scripts/slice/git.mjs` classifies forced worktree removal: an unregistered empty real directory whose deletion fails returns a deferred-directory result after pruning and branch deletion; all other forced worktree-removal failures throw actionable `WORKTREE_REMOVE_FAILED`. `scripts/slice/lifecycle.mjs` propagates deferred directories as transient warnings across close/reconcile/recover/teardown/discard/rollback and keeps the `worktreeRemoved` checkpoint unset when deferred so retries re-evaluate. CLI already renders lifecycle warnings; `index.js` extends deleted-result plugin formatting.

**Tech Stack:** Node.js >=20 ESM, zero runtime dependencies, `node:test`, `node:fs`, `node:child_process`, mocked `spawnSync`/`fs` seams.

**Spec:** `docs/superpowers/specs/2026-12-23-worktree-removal-locked-directory-design.md`

## Global Constraints

- SOWA stays pure ESM JavaScript with zero runtime dependencies; Node.js `>=20` (`package.json` `engines.node`).
- Do not edit `AGENTS.md`, `package.json`, `.sowa/config.json`, or add dependencies/tools.
- Automated tests never invoke live WSL, Podman, portproxy, or the OpenCode host. The Windows locked-cwd test spawns only a local `node` child process to hold cwd and is skipped outside `win32`.
- Code comments must not cite specs, plans, docs, ADRs, or checklists. Modified files are UTF-8 without BOM, LF line endings, final newline.
- Each task may modify only its listed files. Do not commit; the orchestrator commits only after `task-verifier PASS`.
- Deferred removal only for `force: true`, worktree unregistered, path exists as a real non-symlink empty directory, and removal failed. Existing successful `fs.rmSync` behavior for unregistered non-directory paths (files/symlinks) is preserved.
- Normal return shape stays `{ removedWorktree, removedBranch }`; deferred shape is `{ removedWorktree: true, removedBranch, deferredDirectory: worktreePath }`.
- Forced actionable failure: `SliceError` code `WORKTREE_REMOVE_FAILED`, message `Failed to remove worktree "${worktreePath}" for slice "${sliceId}" (branch "${branch}"): ${detail}. Stop processes that may still use the worktree as their working directory (for example MCP servers, terminals, language servers, or watchers), then run "slice recover --slice ${sliceId}". State remains recoverable.`, details `{ sliceId, worktreePath, branch, error: detail, ...(causeCode ? { causeCode } : {}) }`; `causeCode` is OS `err.code` when available, otherwise `'GIT_COMMAND_FAILED'` for git worktree removal failure.
- Branch deletion and `git worktree prune` failures keep propagating existing `GIT_COMMAND_FAILED` errors; non-force behavior/codes are unchanged.
- Deferred removal does not advance `worktreeRemoved`/`branchRemoved` gating checkpoints; retries re-run `removeWorktree` and re-emit warning or remove the directory once unlocked.
- Warning text for deferred directory: `Worktree contents and branch "feat/${sliceId}" for slice "${sliceId}" were removed, but empty directory "${deferredDirectory}" could not be deleted (a process likely still uses it as its working directory). Stop processes such as MCP servers, terminals, language servers, or watchers using it, then delete the empty directory manually before reusing slice "${sliceId}".`
- Transient warnings attach only to successful lifecycle results and are never persisted in slice/sandbox records. Failed operations do not return warnings. `handleSessionBoundary` is out of scope for warning propagation.

## Review Focus

1. Deferred classification must be narrow: only forced + unregistered + real empty directory + removal failure; still-registered, non-empty, non-directory removal failures, and `lstat`/`readdir` errors must not defer; successful non-directory `fs.rmSync` behavior stays unchanged.
2. Already-deregistered path edge cases: failed `git worktree remove --force` followed by missing path is success; followed by fallback `fs.rmSync` success is normal success; followed by fallback failure on empty dir is deferred.
3. Checkpoint/retry warning behavior: deferred close/discard removal must not set `worktreeRemoved`/`branchRemoved` checkpoint fields; a cleanup failure retry must re-call `removeWorktree` and either re-emit warning (still locked) or finish without warning (lock released).
4. Error/remediation and warning rendering: forced non-deferrable failures include slice id/path/branch/cause/remediation; branch/prune/non-force errors keep existing git codes; CLI stderr and plugin deleted-result content render `Warning: ...` without changing stdout/exit/schemas.
5. Lifecycle coverage: close, reconcile, recover, teardown-closing, discard, and recoverStartPhases return warnings on success without persisting them; `handleSessionBoundary` and failed-start rollback warning loss are documented as out of warning delivery.

## Verification Plan

- **Pipeline audit:** `READY (at dc6ed51ece391d4a89b54f5b273abf0d2aacaf4c)` — `pipeline-auditor` returned READY with `no changes`; permanent `AGENTS.md` checks already split into Task-level and Slice-level.
- **Slice base:** `dc6ed51ece391d4a89b54f5b273abf0d2aacaf4c` (parent of the Task 1 commit; current HEAD). Isolation is disabled (`.sowa/config.json` `worktree.enabled: false`, `sandbox.enabled: false`); the orchestrator commits directly on main after each `task-verifier PASS`.
- **Task-level / Slice-level:** permanent commands from `AGENTS.md` `## Checks` — `npm run check`, `npm test`. Run both for each task; slice verification additionally runs `git diff --check dc6ed51ece391d4a89b54f5b273abf0d2aacaf4c..HEAD` and the full permanent pipeline.
- **Not applicable:** permanent opt-outs from `AGENTS.md`: install (`none — zero runtime dependencies`), single test (`none — use npm test`), lint/format (`none`), typecheck (`none`), build (`none`), integration/E2E (`none`), CI (`none`).
- **Slice exceptions:** none.
- **Expected Not verified:** live OpenCode/MCP child process lifecycle and cwd behavior in the actual OpenCode V2 host; live CLI/plugin rendering in OpenCode V2 host including absence of warnings through `handleSessionBoundary` auto-flows; manual deletion of a deferred empty directory after the user stops the locking process. Report as `Not verified`, never `PASS`.

---

### Task 1: Worktree removal deferred and actionable failure in Git module

**Files:**
- Modify: `scripts/slice/git.mjs`
- Modify: `tests/slice/git.test.mjs`

**Interfaces:**
- Consumes: existing `runGit`, `spawnGit`, `branchExists`, `listWorktreePaths`, `samePath`, `gitError`, `SliceError`.
- Produces: `export function removeWorktree(mainRoot, sliceId, options = {})` returning `{ removedWorktree, removedBranch }` normally or `{ removedWorktree: true, removedBranch, deferredDirectory: worktreePath }` for deferred forced removal. Internal helpers `inspectEmptyWorktreeDirectory(worktreePath)` and `makeWorktreeRemoveError({ sliceId, worktreePath, branch, detail, causeCode })`. `spawnGit` calls `childProcess.spawnSync` via default `import childProcess from 'node:child_process'` so tests can mock with `mock.method(childProcess, 'spawnSync', ...)`.

- [ ] **Step 1: Write failing git tests**

In `tests/slice/git.test.mjs`:
- Extend `node:test` import with `mock` and add `import childProcess from 'node:child_process'` while keeping `{ spawnSync }` for the test helper.
- Add a helper `mockFsMethod(t, name, implementation)` using `mock.method(fs, name, implementation)` and `t.after(() => handle.mock.restore())`; delegate non-target paths to the original method. Mock `childProcess.spawnSync` similarly and delegate unrelated git commands to original `spawnSync`.
- Add tests with these names and assertions:
  1. `removeWorktree defers an unregistered empty worktree directory when deletion is locked`
     - init repo with `.gitignore` `.worktrees/`, initial commit; `runGit(repo, ['branch', 'feat/locked'])`; create empty `.worktrees/locked`.
     - mock `fs.rmSync` to throw `Object.assign(new Error('simulated locked dir'), { code: 'EPERM' })` only for `path.resolve(target) === path.resolve(worktreePath)` first call, then delegate.
     - call `removeWorktree(repo, 'locked', { force: true })`; assert deepEqual `{ removedWorktree: true, removedBranch: true, deferredDirectory: worktreePath }`; branch gone (`gitStatus(show-ref...) === 1`); `fs.existsSync(worktreePath) === true`, `fs.readdirSync(worktreePath)` empty.
     - call again `{ force: true }` after fallback allowed to delegate; assert deepEqual `{ removedWorktree: true, removedBranch: false }`, `'deferredDirectory' in result === false`, path gone.
  2. `removeWorktree throws actionable WORKTREE_REMOVE_FAILED for non-empty unregistered directory`
     - branch `feat/blocked`, `.worktrees/blocked/file.txt`; mock `fs.rmSync` throw `Object.assign(new Error('simulated locked dir'), { code: 'EPERM' })` for target.
     - assert throws SliceError code `WORKTREE_REMOVE_FAILED`; message matches `/blocked/`, `/feat\/blocked/`, `/MCP servers/`, `/slice recover --slice blocked/`, `/State remains recoverable/`, `/simulated locked dir/`; `details` equals `{ sliceId: 'blocked', worktreePath, branch: 'feat/blocked', error: /simulated locked dir/, causeCode: 'EPERM' }` (assert `error` string contains simulated); branchExists true, file exists.
  3. `removeWorktree preserves successful removal of non-directory paths and rejects failed removal`
     - write regular file at `.worktrees/file-one`, create branch `feat/file-one`, call `removeWorktree(repo, 'file-one', { force: true })`; assert deepEqual `{ removedWorktree: true, removedBranch: true }`, no `deferredDirectory` key, file gone, branch gone.
     - recreate as file and branch `feat/file-two`; mock `fs.rmSync` throw `Object.assign(new Error('simulated file lock'), { code: 'EBUSY' })` for target; assert `WORKTREE_REMOVE_FAILED` with `details.causeCode === 'EBUSY'`, file and branch remain.
  4. `removeWorktree treats inspection errors as non-deferrable`
     - branch `feat/inspect`, empty `.worktrees/inspect`; mock `fs.rmSync` throw EPERM for target and `fs.readdirSync` throw `Object.assign(new Error('inspection failed'), { code: 'EACCES' })` for target; assert `WORKTREE_REMOVE_FAILED` (no deferred result), directory remains.
  5. `removeWorktree reports still-registered git worktree removal failure`
     - create worktree via `createWorktree(repo, 'still-registered')`; mock `childProcess.spawnSync` so when `cmd === 'git'` and args include `'worktree'` and `'remove'` returns `{ status: 1, stdout: '', stderr: 'simulated git remove failure' }`; delegate all other calls.
     - assert throws `WORKTREE_REMOVE_FAILED`, `details.causeCode === 'GIT_COMMAND_FAILED'`, `details.error` matches `/simulated git remove failure/`, message contains slice id/path/branch and remediation; branch and registered worktree/path remain.
  6. `removeWorktree handles git removal failure after deregistration`
     - create worktree `post-remove`; mock spawnSync wrapper: for `worktree remove` call original `spawnSync` then return synthetic failure `{ status: 255, stdout: '', stderr: 'simulated post-deregister failure' }`; delegate other commands.
     - case success fallback: wrapper removes real worktree then recreates empty directory before returning failure, with no fs mock; assert `removeWorktree` returns `{ removedWorktree: true, removedBranch: true }`, no `deferredDirectory`, path/branch gone.
     - case missing path: wrapper removes real worktree and does not recreate directory; assert same normal result, path/branch gone.
     - case fallback failure: wrapper removes real worktree, recreates empty directory, returns failure; mock `fs.rmSync` throw EPERM for target; assert deferred result `{ removedWorktree: true, removedBranch: true, deferredDirectory: worktreePath }`, branch gone, empty dir exists.
  7. `removeWorktree preserves git errors from branch deletion and worktree prune`
     - branch delete failure: create worktree `branch-fail`, mock spawnSync to return `{ status: 1, stdout: '', stderr: 'simulated branch delete failure' }` for args including `'branch'` and `'-D'`; call force; assert SliceError code `GIT_COMMAND_FAILED` (not `WORKTREE_REMOVE_FAILED`), message includes simulated failure; path gone, branch still exists.
     - prune failure: create worktree `prune-fail`, delete worktree directory manually with `fs.rmSync(worktreePath,{recursive:true,force:true})` before mocking; mock spawnSync return failure for args containing `'worktree'` and `'prune'`; call force; assert code `GIT_COMMAND_FAILED`, message includes simulated prune failure.
  8. Windows-only test `removeWorktree defers empty locked directory held by child process cwd` with `{ skip: process.platform !== 'win32' }`
     - init repo with `.gitignore` and base commit; create worktree `locked-cwd`; spawn `process.execPath` child with `cwd: worktreePath`, `stdio: ['ignore', 'pipe', 'ignore']`, script `process.stdout.write('ready\\n'); setInterval(() => {}, 10000)`; await `ready` with timeout; call real `removeWorktree(repo, 'locked-cwd', { force: true })`; assert deferred result, branch gone, path exists and empty; kill child and await exit in `finally`, then call `removeWorktree` again `{ force: true }` and assert path gone/`removedBranch:false`.
     - Ensure child is killed before temp directory cleanup.

- [ ] **Step 2: Run tests to verify failure**

Run: `npm test`
Expected: FAIL — new tests fail because current `removeWorktree` throws raw git errors / does not defer / does not emit actionable details.

- [ ] **Step 3: Implement forced removal classification in `scripts/slice/git.mjs`**

- Change import to `import childProcess from 'node:child_process';` and use `childProcess.spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: MAX_BUFFER, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...extraEnv } })` in `spawnGit`.
- Add internal helpers:
  - `inspectEmptyWorktreeDirectory(worktreePath)` returns true only when `fs.lstatSync(worktreePath).isDirectory()` and `fs.readdirSync(worktreePath).length === 0`; any exception returns false.
  - `makeWorktreeRemoveError({ sliceId, worktreePath, branch, detail, causeCode })` returns `SliceError` with exact code/message/details from Global Constraints; `detail` is trimmed string, `causeCode` included only when non-empty string.
- Rework `removeWorktree` forced path per spec:
  - Keep record validation and `force` check.
  - Instrument `registered`/`pathExists` as today.
  - For `registered && pathExists` and `force: true`: try `runGit(rootAbs, ['worktree','remove','--force',worktreePath])`; catch git error:
    - reload registration with `listWorktreePaths(rootAbs).some(...)`; if still registered, throw `makeWorktreeRemoveError` with `causeCode: 'GIT_COMMAND_FAILED'`, `detail` from caught error message;
    - if no longer registered: if path exists, try `fs.rmSync` with existing recursive/force/maxRetries/retryDelay; on rm error, if `inspectEmptyWorktreeDirectory(worktreePath)` set deferred; else throw `makeWorktreeRemoveError` with `causeCode` from rm error code and detail from rm error message; then run `git worktree prune` if not deferred (and also before branch deletion in deferred path); if path missing, just prune and treat removed.
  - For `registered && !pathExists`: keep existing prune.
  - For `!registered && pathExists`: if `!force` keep `WORKTREE_NOT_REGISTERED`; if force try `fs.rmSync`; on error if `inspectEmptyWorktreeDirectory` set deferred else throw `makeWorktreeRemoveError` with `causeCode` rm code + detail; on success prune and removedWorktree true.
  - After classification, delete branch if exists as today (errors propagate `GIT_COMMAND_FAILED`); return normal shape or deferred shape with `deferredDirectory: worktreePath` only when deferred.
  - Do not normalize non-force git errors, branch-delete errors, or prune errors into `WORKTREE_REMOVE_FAILED`.

- [ ] **Step 4: Run tests and contract check**

Run:
```bash
npm test
npm run check
```
Expected: all tests pass; `sowa check-contracts: ok (6 agents, 1 skill, workflow.md)`.

---

### Task 2: Deferred checkpoint and warning propagation for close/recover/teardown/discard

**Files:**
- Modify: `scripts/slice/lifecycle.mjs`
- Modify: `tests/slice/lifecycle-close.test.mjs`
- Modify: `tests/slice/lifecycle-ops.test.mjs`

**Interfaces:**
- Consumes: `removeWorktree` deferred shape from Task 1; existing `attachWarnings(result, ctx)` and `buildContext` `warnings: []`.
- Produces internal helpers in `lifecycle.mjs`:
  - `getDeferredWorktreeDirectory(removal) -> string|null` returns non-empty string `removal.deferredDirectory` only for plain object, else null.
  - `recordDeferredWorktreeWarning(ctx, sliceId, removal) -> void` pushes one warning string into `ctx.warnings` using exact text from Global Constraints when `getDeferredWorktreeDirectory` returns a string.
- Produces successful warning propagation for `closeSlice`, `reconcileClosing`, `teardownSlice`, `discardSlice`, `recoverSlice`; deferred checkpoint behavior in `finalizeCloseRemovalLocked` and `runDiscardFlow`.

- [ ] **Step 1: Write failing lifecycle tests**

In `tests/slice/lifecycle-close.test.mjs` (reuse `setupActiveSlice`, `makeTempDir`, `realRemoveLocalExclude`, `writeSlice`, `readSlice`, `readSandbox`, existing fixture patterns):
1. `closeSlice returns transient deferred worktree warning without persisting it`
   - setup `setupActiveSlice(t, { sandbox: true, onVerifiedClosed: 'volumes', composeText: STANDARD_COMPOSE })`.
   - override deps with `git: { removeWorktree: (mainRoot, id, options) => { calls.push(...); return { removedWorktree: true, removedBranch: true, deferredDirectory: fixture.worktreePath }; } }`.
   - call `closeSlice({ mainRoot, sliceId: SLICE_ID, env, stateHome, deps })`; assert result deepEqual `{ deleted: true, warnings: [expectedWarning] }` with exact warning text using `SLICE_ID`/worktreePath; assert worktree remove called once with `{ force: true }`; `readSlice/readSandbox` null; every `writeSnapshots` record has no own `warnings` property and `cleanup?.close?.worktreeRemoved !== true`.
2. `deferred close warning is re-emitted after a later cleanup failure`
   - same setup; `git.removeWorktree` always returns deferred result and increments calls; `git.removeLocalExclude` throws `new Error('exclude removal failed')` first call then delegates real implementation next calls.
   - first `closeSlice` rejects matching `/exclude removal failed|close failed/i`; persisted record phase `closing_remove_worktree`, `cleanup?.close?.worktreeRemoved !== true`.
   - call `recoverSlice({ mainRoot, sliceId, deps })`; assert result `{ deleted: true, warnings: [expectedWarning] }`; removeWorktree calls length 2; record null; persisted records lack warnings.
   - subcase lock released: fresh fixture, first close fails cleanup after deferred; retry `recoverSlice` with `git.removeWorktree` returning `{ removedWorktree: true, removedBranch: true }` (no deferred) and real removeLocalExclude; assert deepEqual `{ deleted: true }` (no warnings) and removeWorktree calls length 2.
3. `closeSlice keeps resumable state when worktree removal fails and retry finishes`
   - setup fixture; deps `git.removeWorktree` first throws `new SliceError('worktree locked', { code: 'WORKTREE_REMOVE_FAILED' })`, next returns `{ removedWorktree: true, removedBranch: true }`.
   - first `closeSlice` rejects preserving code `WORKTREE_REMOVE_FAILED`; phase `closing_remove_worktree`, record exists, `worktreeRemoved !== true`; second call recovers with `closeSlice` or `recoverSlice` -> `{ deleted: true }`, record null.
4. `reconcileClosing returns transient deferred warning`
   - use existing `reconcileClosing finalizes closing_remove_worktree cleanup...` fixture setup at `tests/slice/lifecycle-close.test.mjs` around lines 1912-1968 but with real worktree still present and `cleanup.close.worktreeRemoved` false; merge slice branch ff and write `closing_remove_worktree` record with `mergedSha: sliceTip`, `cleanup.close: { mode: 'volumes', step: 'remove_worktree', cleanupComplete: true, sessionConfirmed: true }`.
   - override `deps.git.removeWorktree` returning deferred result; call `reconcileClosing({ mainRoot: repo, sliceId: SLICE_ID, deps })`; assert `{ deleted: true, warnings: [expectedWarning] }`, record null.
5. `teardownSlice closing flow returns transient deferred warning`
   - use existing `setupDerivedSliceFixture(t, { onVerifiedClosed: 'containers' })` pattern from teardown tests; call `closeSlice` to reach `closed_pending_teardown`; then call `teardownSlice({ mainRoot, sliceId, volumes: true, deps: { ...fixture.deps, git: { removeWorktree: () => deferredResult } } })`; assert `{ deleted: true, warnings: [expectedWarning] }`, record/sandbox null; no persisted warnings.
6. `recoverSlice finalizes closing_remove_worktree with deferred warning`
   - use setupActiveSlice sandbox false or existing crash pattern at tests/slice/lifecycle-ops.test.mjs:2456; create/close fail so record sits `closing_remove_worktree` with worktree not yet removed, then call `recoverSlice` with fake removeWorktree deferred; assert `{ deleted: true, warnings: [expectedWarning] }`, record null.

In `tests/slice/lifecycle-ops.test.mjs`:
7. `discardSlice returns transient deferred warning and retries after cleanup failure`
   - setup `setupActiveSlice(t, { sandbox: true, onVerifiedClosed: 'volumes', composeText: STANDARD_COMPOSE })`; override `deps.git.removeWorktree` returning deferred (count calls); override `removeLocalExclude` to throw first call then delegate.
   - first `discardSlice({ mainRoot: repo, sliceId: SLICE_ID, force: true, deps })` rejects; persisted record phase `discarding`, `cleanup?.discard?.worktreeRemoved !== true`.
   - retry `discardSlice({ mainRoot: repo, sliceId: SLICE_ID, force: true, deps })` with same fake deferred removeWorktree and working removeLocalExclude; assert `{ deleted: true, warnings: [expectedWarning] }`; removeWorktree calls length 2; record null; persisted records never contain warnings.
8. `recoverSlice returns transient deferred warning for resumed discard`
   - setup discarding state with `worktreeRemoved` not true and fake deferred removeWorktree; call `recoverSlice`; assert result `{ deleted: true, warnings: [expectedWarning] }`; record null.

- [ ] **Step 2: Run tests to verify failure**

Run: `npm test`
Expected: FAIL — lifecycle results lack `warnings`, and deferred removal still advances `worktreeRemoved` / retries skip `removeWorktree`.

- [ ] **Step 3: Implement helpers, checkpoint rule, and warning propagation in `scripts/slice/lifecycle.mjs`**

- Add `getDeferredWorktreeDirectory(removal)` and `recordDeferredWorktreeWarning(ctx, sliceId, removal)` near `attachWarnings`; exact warning text from Global Constraints.
- In `finalizeCloseRemovalLocked`:
  - capture `const removal = await Promise.resolve(ctx.git.removeWorktree(mainRoot, sliceId, { force: true }));`
  - call `recordDeferredWorktreeWarning(ctx, sliceId, removal)`.
  - only call `setCloseCheckpointLocked(..., { worktreeRemoved: true })` when `getDeferredWorktreeDirectory(removal) === null`; when deferred, continue with current record unchanged for checkpoint.
- In `runDiscardFlow`:
  - capture removal result; call `recordDeferredWorktreeWarning(ctx, sliceId, removal)`;
  - only `update({ worktreeRemoved: true, branchRemoved: true })` when no deferred directory; when deferred leave checkpoints untouched.
- Wrap successful returns with `attachWarnings(result, ctx)`:
  - `closeSlice`: deleted -> `attachWarnings({ deleted: true }, ctx)`, record -> `attachWarnings(outcome.record, ctx)`.
  - `reconcileClosing`: same for deleted/record outcomes.
  - `teardownSlice`: wrap every successful return path (including closing-flow deleted/record and `teardownStackLocked` results) with `attachWarnings`; empty warnings return original object unchanged.
  - `discardSlice`: wrap `runDiscardFlow` returns for both `discarding` and final paths.
  - `recoverSlice`: wrap every successful return (aborted/closed_pending snapshot, rollback results, confirmed awaiting record, active no-merge snapshot, closing flow deleted/record, discarding flow result) with `attachWarnings`; do not wrap thrown errors.
- Do not modify `rollbackStartTransaction`, `recoverStartPhases`, `handleSessionBoundary`, or start/resume paths in this task.

- [ ] **Step 4: Run tests and contract check**

Run:
```bash
npm test
npm run check
```
Expected: all tests pass; `sowa check-contracts: ok (6 agents, 1 skill, workflow.md)`.

---

### Task 3: Rollback and recoverStartPhases deferred warning propagation

**Files:**
- Modify: `scripts/slice/lifecycle.mjs`
- Modify: `tests/slice/lifecycle-start.test.mjs`

**Interfaces:**
- Consumes: `getDeferredWorktreeDirectory`, `recordDeferredWorktreeWarning`, `attachWarnings` from Task 2; deferred `removeWorktree` result from Task 1.
- Produces warning collection in `rollbackStartTransaction` and `attachWarnings` on every successful `recoverStartPhases` return.

- [ ] **Step 1: Write failing start/recovery tests**

In `tests/slice/lifecycle-start.test.mjs` (reuse `setupDerivedSliceFixture`, `writeSlice`, `readSlice`, `realRemoveLocalExclude` pattern from `rollback cleanup failure after worktree removal...` test around line 2576):
1. `recoverStartPhases returns transient deferred worktree warning on rollback`
   - setup `setupDerivedSliceFixture(t, {})`; write slice phase `rolling_back`; deps `git: { removeWorktree: (mainRoot, id, options) => { calls.push({ mainRoot, id, options }); return { removedWorktree: true, removedBranch: true, deferredDirectory: fixture.worktreePath }; } }` and removeLocalExclude working real implementation.
   - call `recoverStartPhases({ mainRoot: fixture.repo, sliceId: SLICE_ID, env: fixture.env, stateHome: fixture.stateHome, deps })`; assert deepEqual `{ deleted: true, warnings: [expectedWarning] }` (expected exact warning using fixture.worktreePath); removeWorktree called once with `{ force: true }`; record null; snapshots have no `warnings` property.
2. `recoverStartPhases re-emits deferred warning after rollback cleanup failure`
   - same setup; `git.removeWorktree` always returns deferred; `git.removeLocalExclude` throws first call then delegates real.
   - first `recoverStartPhases` rejects matching `/exclude removal failed|rollback/i`; record remains `rolling_back`.
   - second `recoverStartPhases` succeeds `{ deleted: true, warnings: [expectedWarning] }`; removeWorktree called twice; record null.
   - subcase lock released: fresh fixture; first call fails cleanup after deferred; second call with `removeWorktree` returning `{ removedWorktree: true, removedBranch: true }` and working removeLocalExclude returns deepEqual `{ deleted: true }` (no warnings); removeWorktree called twice.
3. `startSlice rollback with deferred removal still throws original error without returning warnings`
   - use existing failed-start pattern where `startSlice` fails and rolls back; override deps.git.removeWorktree returning deferred result; assert startSlice rejects with original error; record null; rejected error has no `warnings` property (documented failed-operation behavior). Keep test deterministic with existing fixture pattern.

- [ ] **Step 2: Run tests to verify failure**

Run: `npm test`
Expected: FAIL — `recoverStartPhases` results lack warnings; rollback does not record deferred warning.

- [ ] **Step 3: Implement rollback hook and `recoverStartPhases` wrapping in `scripts/slice/lifecycle.mjs`**

- In `rollbackStartTransaction`, replace the direct `await ctx.git.removeWorktree(...)` call with:
  ```js
  const removal = await Promise.resolve(ctx.git.removeWorktree(mainRoot, sliceId, { force: true }));
  recordDeferredWorktreeWarning(ctx, sliceId, removal);
  ```
  Keep all existing checkpoints, retry semantics, and error propagation unchanged.
- In `recoverStartPhases`, wrap every successful return with `attachWarnings`:
  - `result?.deleted ? { deleted: true } : result` rollback returns (both starting/rolling_back and awaiting mismatch);
  - confirmed awaiting-session-move record return;
  - keep thrown errors unchanged and without warnings.
- Do not alter `handleSessionBoundary` or `startSlice` error behavior.

- [ ] **Step 4: Run tests and contract check**

Run:
```bash
npm test
npm run check
```
Expected: all tests pass; `sowa check-contracts: ok (6 agents, 1 skill, workflow.md)`.

---

### Task 4: Render warnings for deleted lifecycle results in CLI and plugin tools

**Files:**
- Modify: `index.js`
- Modify: `tests/slice/cli.test.mjs`
- Modify: `tests/slice/plugin-slice.test.mjs`

**Interfaces:**
- Consumes: successful lifecycle results may be `{ deleted: true, warnings: string[] }` or record results with `warnings` from Tasks 2–3. CLI `scripts/slice.mjs` already calls `writeResultWarnings(writeErr, result)` after `writeSliceResult`; no CLI code change expected.
- Produces: `formatSliceRecordResult` in `index.js` appends `Warning: <text>` lines for deleted as well as non-deleted object results; tool schemas unchanged.

- [ ] **Step 1: Write failing CLI/plugin tests**

In `tests/slice/cli.test.mjs`:
- Add test `slice close and recover print lifecycle warnings for deleted results to stderr`:
  - loop cases `close` with `closeSlice` returning `{ deleted: true, warnings: ['close warning'] }`, argv `['slice','close','--slice','alpha']`, expected stdout `Slice alpha: closed; record removed\n`; and `recover` with `recoverSlice` returning `{ deleted: true, warnings: ['recover warning'] }`, argv `['slice','recover','--slice','alpha']`, expected stdout `Slice alpha: recovered; record removed\n`.
  - assert `result.code === 0`; stdout exact; stderr `Warning: close warning\n` / `Warning: recover warning\n`.
  - existing no-warning lifecycle CLI cases still assert `stderr === ''`.

In `tests/slice/plugin-slice.test.mjs`:
- Add test `slice close and recover tool content appends warning lines for deleted results`:
  - register slice tools with lifecycle `closeSlice: async () => ({ deleted: true, warnings: ['warning close'] })` and `recoverSlice: async () => ({ deleted: true, warnings: ['warning recover'] })`; use existing registration setup pattern from `slice start and resume tool content appends warning lines` test around line 692.
  - execute `sowa_slice_close` and `sowa_slice_recover` with `{ sliceId: 'demo-slice' }` and session context; assert `sowa_slice_close` content equals `Slice demo-slice: closed; record removed\nWarning: warning close`; `sowa_slice_recover` content equals `Slice demo-slice: recovered; record removed\nWarning: warning recover`.
  - keep existing non-deleted/no-warning outputs unchanged.

- [ ] **Step 2: Run tests to verify failure**

Run: `npm test`
Expected: FAIL — plugin deleted results omit warning lines (CLI test may already pass because CLI already renders warnings; that is acceptable, keep it as regression coverage).

- [ ] **Step 3: Implement deleted-result warning formatting in `index.js`**

- In `formatSliceRecordResult`:
  - For `isPlainObject(result) && result.deleted === true`: build `lines = [`Slice ${requestedSliceId}: ${actionLabel}; record removed`]`, append `Warning: ${String(warning)}` for each element of `result.warnings` when array, and return `lines.join('\n')`.
  - Non-deleted object branch keeps existing appended warning behavior; non-object branch returns current text unchanged.
- Do not change `scripts/slice.mjs` unless a CLI test demonstrates an actual gap; do not change tool schemas.

- [ ] **Step 4: Run tests and contract check**

Run:
```bash
npm test
npm run check
```
Expected: all tests pass; `sowa check-contracts: ok (6 agents, 1 skill, workflow.md)`.

---

### Task 5: Document locked worktree cleanup and warning scope

**Files:**
- Modify: `README.md`
- Modify: `skills/sowa-config/references/schema.md`

**Interfaces:**
- Consumes implemented behavior/messages from Tasks 1–4.
- Produces accurate user/schema documentation; no config/skill contract tokens added or removed.

- [ ] **Step 1: Update README**

In `README.md`:
- In the Worktree / WSL sandbox area, add a concise **Locked worktree cleanup (Windows)** note:
  - when Git deregisters a worktree and empties the directory but a process (MCP server, terminal, language server, watcher) keeps its cwd there, forced removal returns a deferred empty directory, deletes the branch, completes close/recover/discard/teardown cleanup, and returns a transient `Warning: ...` with the empty path; stop the process and delete the empty directory manually before reusing the slice id (SOWA rejects an existing `.worktrees/<id>` path);
  - if the worktree is still registered or the directory cannot be removed and is not an empty real directory, SOWA fails closed with `WORKTREE_REMOVE_FAILED` naming slice/path/branch/cause and instructs to stop processes using the worktree as cwd and run `slice recover --slice <id>`; state remains resumable;
  - failed start rollback and `handleSessionBoundary` auto-continuation that complete with a deferred empty directory do not return a warning (no successful lifecycle result/warning channel), so the empty directory must be deleted manually after stopping the process.
- Update the existing warning paragraph at `README.md` lines ~346-350 (currently says warnings render only for `sowa_slice_start`/`sowa_slice_resume`): say warnings render as `Warning: ...` on CLI stderr and in plugin tool content for successful lifecycle results, including deleted `sowa_slice_close`/`sowa_slice_recover`/discard/teardown results; warnings remain transient and never persisted, failed operations do not return warnings.
- Keep existing documented tokens/structure; do not mention implementation-only test seams.

- [ ] **Step 2: Update schema warning scope**

In `skills/sowa-config/references/schema.md` around lines 163-173:
- Keep image-policy warning details and `sandbox.pre_start`/digest remediation.
- Clarify that `slice start`/`slice resume` image-policy warnings are returned transiently on success, and that the same transient lifecycle warning channel/rendering also carries other successful lifecycle warnings such as deferred locked-worktree cleanup on close/reconcile/recover/discard/teardown (including plugin deleted-result content). Warnings are never persisted; failed operations do not return warnings. Do not remove any existing required tokens.

- [ ] **Step 3: Run contract and full checks**

Run:
```bash
npm run check
npm test
git diff --check
```
Expected: `sowa check-contracts: ok (6 agents, 1 skill, workflow.md)`; all tests pass; clean diff check.

---

## Self-Review Notes

- Spec coverage: forced removal classification/deferred/fail-closed/non-dir/fallback/still-registered/branch-or-prune errors (Task 1), close/reconcile/teardown/discard/recover warnings and checkpoint retry behavior (Task 2), rollback/recoverStartPhases warnings and failed-start no-warning behavior (Task 3), CLI/plugin deleted warning rendering (Task 4), README/schema docs including failed-start/boundary warning loss and slice-id reuse cleanup (Task 5).
- Interfaces consistent: `deferredDirectory` string optional on `removeWorktree` result; `getDeferredWorktreeDirectory`/`recordDeferredWorktreeWarning` internal lifecycle helpers; warnings string arrays transient only; error code/details/message exact; `handleSessionBoundary` untouched.
- Tests own each Review Focus item: narrow classification/error contract in Task 1; checkpoint/retry warning in Tasks 2–3; rendering in Task 4; docs in Task 5. No live WSL/Podman/OpenCode host calls.
