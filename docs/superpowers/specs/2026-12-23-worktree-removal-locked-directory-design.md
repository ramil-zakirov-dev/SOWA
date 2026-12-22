# Locked Worktree Directory Removal and Recovery Design

## Context and Intent

On Windows, slice close and recovery can get stuck in phase
`closing_remove_worktree` when a long-lived child process keeps its working
directory inside the slice worktree. In the reported case, an OpenCode MCP
child process stayed alive with `cwd = <repo>/.worktrees/<slice-id>` after the
session returned to main. SOWA then failed with raw `EBUSY`/`EPERM` errors,
left the branch and slice record behind, and `sowa_slice_recover` could not
finish until the user manually found and stopped the process.

This is a single isolated slice; no new stage framing is needed. The intent is
to make SOWA truthful about what was removed, avoid unnecessary stuck close
states in the common Windows partial-removal case, and give actionable
recovery guidance when non-empty data is still locked.

## Goals

- In `removeWorktree`, detect the Windows partial-removal state where Git has
  already deregistered the worktree and emptied its directory, but the now
  empty directory cannot be deleted because a process holds its cwd.
- Treat that specific state as a successful worktree removal with a deferred
  empty-directory cleanup result, delete the slice branch, and let lifecycle
  cleanup complete.
- Surface a transient lifecycle warning for deferred empty directories in CLI
  stderr and plugin tool content, without persisting warnings in slice or
  sandbox records.
- For forced worktree-removal failures where the path is still registered or
  cannot be removed and is not an unregistered empty real directory, fail
  closed with an actionable `WORKTREE_REMOVE_FAILED` error that names the
  slice, worktree path, branch, cause, and recovery command/instructions.
  Keep existing successful `fs.rmSync` removal behavior for unregistered
  non-directory paths (files/symlinks).
- Preserve the existing state machine phases, checkpoints, and resumability;
  existing stuck records must recover without manual state surgery once the
  deferred behavior is in place.
- Update tests and documentation, including README and the schema warning-scope
  text.

## Non-Goals

- No automatic detection, reporting, or termination of Windows processes that
  hold a worktree cwd.
- No OpenCode host/MCP cwd integration or changes to how child processes are
  spawned.
- No new persisted cleanup queue, state file, phase, checkpoint field, or
  slice record schema field.
- No change to worktree creation, compose derivation, sandbox behavior, SOWA
  config schema, or contract guards.
- No retry/backoff policy changes beyond the existing `fs.rmSync` settings.
- No attempt to defer removal when the worktree is still registered or the
  directory is not empty.
- No pre-check rejecting unregistered non-directory paths that `fs.rmSync` can
  remove successfully; existing behavior is preserved.
- No warning propagation through `handleSessionBoundary`, which returns only
  `{}`/`{ blocked }` and has no user-facing warning output channel.
- No live WSL/Podman/portproxy/OpenCode host verification in automated tests.

## Constraints and Verified Facts

- A local Windows reproduction with a real Git repository and a child
  `node` process whose cwd is the slice worktree showed:
  - `git worktree remove --force <path>` exits 255 with
    `error: failed to delete '<path>': Permission denied`, but the worktree is
    already removed from `git worktree list` and all files inside it
    (including `.git`) are deleted; only an empty locked directory remains.
  - Subsequent `fs.rmSync(worktreePath, { recursive: true, force: true,
    maxRetries: 5, retryDelay: 50 })` fails with `EPERM`; `fs.rmdirSync` fails
    with `EBUSY`.
  - `git worktree prune` succeeds, and `git branch -D feat/<slice-id>` succeeds
    even while the empty directory is still locked.
  - After the child process stops, `fs.rmSync` removes the empty directory.
  - `git worktree add -b <branch> <existing-empty-dir> HEAD` succeeds on an
    existing empty directory, but SOWA's start preflight
    (`ensureNoExistingSliceResources`) and `createWorktree` reject any existing
    `.worktrees/<id>` path with `WORKTREE_EXISTS`. Until that behavior changes
    (out of scope), a deferred empty directory must be deleted manually before
    reusing the same slice id; it is harmless on disk only while idle.
- Current `removeWorktree` in `scripts/slice/git.mjs`:
  - For a registered existing worktree, `runGit` throws the raw git error if
    `git worktree remove --force` fails; branch deletion and later lifecycle
    cleanup never run.
  - For an unregistered existing path with `force: true`, `fs.rmSync`
    currently removes directories, regular files, and symlinks on success.
    Errors are wrapped as `WORKTREE_REMOVE_FAILED` with only the OS message and
    details `{ worktreePath, branch }`; branch deletion does not run.
  - Callers in `scripts/slice/lifecycle.mjs` invoke
    `ctx.git.removeWorktree(mainRoot, sliceId, { force: true })` from:
    `finalizeCloseRemovalLocked` (close/reconcile/recover/teardown closing
    flow), `runDiscardFlow` (discard/recover), and `rollbackStartTransaction`
    (start rollback/recover).
- Lifecycle already has transient result warnings:
  - `buildContext` initializes `warnings: []`; `attachWarnings(result, ctx)`
    shallow-copies only successful results with non-empty warnings.
  - CLI `scripts/slice.mjs` already calls `writeResultWarnings(writeErr,
    result)` after `writeSliceResult` for all lifecycle actions, including
    `{ deleted: true, warnings: [...] }`.
  - Plugin `formatSliceRecordResult` in `index.js` appends warnings for
    non-deleted object results, but returns early for deleted results before
    checking warnings.
  - `skills/sowa-config/references/schema.md` and the existing warning
    paragraph in `README.md` currently state that lifecycle warnings occur
    only for successful `slice start`/`slice resume`; they must be updated so
    docs match the broader lifecycle warning scope.
- `closeSlice`, `reconcileClosing`, `teardownSlice`, `discardSlice`,
  `recoverSlice`, and `recoverStartPhases` currently return results without
  `attachWarnings`; successful results with no warnings must remain deep-equal
  to today's values. `handleSessionBoundary` returns `{}`/`{ blocked }` and has
  no warning output channel.
- Existing lifecycle checkpoints set `worktreeRemoved: true` immediately after
  a successful `removeWorktree` call. If later cleanup fails, retries skip
  `removeWorktree`, so a deferred-directory warning would be lost unless the
  checkpoint is held until the directory is actually gone.
- Existing git tests expect non-force dirty worktree removal to fail with the
  existing git error message, and clean/dirty forced removal/idempotence to
  keep working. Existing lifecycle tests also assert that
  `removeWorktree` is not called again once `worktreeRemoved: true` is
  checkpointed.

## Approaches Considered

- **Chosen: deferred empty-directory cleanup plus actionable fail-closed
  fallback.** Detect the deregistered, empty, locked directory state in
  `removeWorktree`, delete the branch, return a deferred-directory marker, and
  finish lifecycle cleanup with a transient warning. For any non-deferrable
  failure, throw an actionable `WORKTREE_REMOVE_FAILED`. Preserve existing
  successful `fs.rmSync` cleanup for unregistered non-directory paths. This
  resolves the real Windows failure without lying about remaining files and
  keeps recovery idempotent.
- **Rejected: actionable error only.** Minimal and fail-closed, but the exact
  reported case would still leave slices stuck in `closing_remove_worktree`
  until the user manually finds and stops the locking process, despite the
  worktree contents and branch already being removable.
- **Rejected: persisted deferred cleanup queue.** Adds a new state mechanism
  for an empty directory that cannot be reused by SOWA until manually deleted;
  retryable removeWorktree warning behavior covers the cleanup guidance without
  new state, so the extra complexity is not warranted.
- **Rejected: inspect/kill locking processes or longer retry/backoff.** Process
  cwd inspection is platform-specific and unreliable without native tooling;
  killing arbitrary user processes is unsafe; retry delays do not help against
  long-lived MCP/terminal processes. Host/MCP cwd behavior belongs to OpenCode,
  not SOWA.

## Design

### 1. Forced worktree removal behavior (`scripts/slice/git.mjs`)

Keep `removeWorktree` input validation, branch naming, and return shape
compatibility. Add an internal helper that determines whether a path is a
direct, non-symlink directory with zero entries (for example via
`fs.lstatSync` + `fs.readdirSync`; any inspection error means "not empty").

For `force: true` (the lifecycle path), implement this flow:

1. **Registered and path exists:**
   - Attempt `git worktree remove --force <worktreePath>`.
   - On success: `removedWorktree = true` as today.
   - On failure: re-check `git worktree list --porcelain`:
     - If still registered: throw actionable
       `WORKTREE_REMOVE_FAILED` (below).
     - If no longer registered: attempt `fs.rmSync` of the path when it still
       exists.
       - If the path no longer exists: run `git worktree prune` and treat the
         worktree as removed (not an error).
       - If removal succeeds: run `git worktree prune` and treat the worktree
         as removed.
       - If removal fails: if the path is an empty real directory, take the
         deferred path (below); otherwise throw actionable
         `WORKTREE_REMOVE_FAILED`.
2. **Registered and path missing:** keep existing `git worktree prune`
   behavior.
3. **Not registered and path exists:**
   - Attempt `fs.rmSync` with existing recursive/force/maxRetries/retryDelay
     behavior. If the path is a regular file or symlink and this succeeds,
     preserve existing successful removal behavior (no pre-check rejection).
   - On success: `git worktree prune` and treat as removed as today.
   - On failure: if the path is an empty real directory, take the deferred
     path; otherwise (including non-directory paths that cannot be removed)
     throw actionable `WORKTREE_REMOVE_FAILED`.
4. **Not registered and path missing:** no worktree removal work as today.

**Deferred path (only `force: true`, unregistered, empty real directory):**

- Run `git worktree prune` (idempotent), delete the branch if it exists using
  the existing `branchExists`/`git branch -D` behavior, and return:
  - `{ removedWorktree: true, removedBranch, deferredDirectory: worktreePath }`
    where `removedWorktree: true` means Git registration and all worktree
    contents are gone; `deferredDirectory` names the remaining empty directory.
- When no directory is deferred, return the exact existing shape
  `{ removedWorktree, removedBranch }` without a `deferredDirectory` key.
- Branch deletion runs even when the empty directory is still locked (verified
  on Windows). If branch deletion or `git worktree prune` fails, propagate the
  existing git error (`GIT_COMMAND_FAILED`); these are not normalized to
  `WORKTREE_REMOVE_FAILED`.

**Actionable forced-removal failure:**

- Throw `SliceError` with code `WORKTREE_REMOVE_FAILED` when forced worktree
  removal fails and the path cannot be deferred (still registered, non-empty,
  non-directory path that cannot be removed, or inspection/removal failure).
- Message must include:
  - slice id, worktree path, and branch;
  - underlying error/git detail (trimmed);
  - concrete remediation: stop processes that may still use the worktree as
    their working directory (for example MCP servers, terminals, language
    servers, or watchers), then run
    `slice recover --slice <sliceId>`;
  - state remains recoverable/resumable (worded clearly in the message).
- Details are `{ sliceId, worktreePath, branch, error, ...(causeCode ? {
  causeCode } : {}) }`, where `error` is the underlying detail string and
  `causeCode` is the OS error code (for example `EPERM`, `EBUSY`, `EACCES`)
  when available, or `GIT_COMMAND_FAILED` for a failed git worktree removal.
- This normalization applies only to forced worktree-removal failures. With
  `force: false`, keep existing behavior and codes:
  - dirty/registered git failure remains the existing git error
    (`GIT_COMMAND_FAILED`);
  - existing unregistered path without force remains
    `WORKTREE_NOT_REGISTERED`.
- Branch deletion and `git worktree prune` failures keep propagating their
  existing git errors and are outside `WORKTREE_REMOVE_FAILED`
  normalization.

### 2. Lifecycle warning propagation (`scripts/slice/lifecycle.mjs`)

- Add a small helper that inspects the return value of
  `ctx.git.removeWorktree(...)`. If it is a plain object with a non-empty string
  `deferredDirectory`, push one warning string into `ctx.warnings`.
- Warning text must include:
  - the slice id and deferred directory path;
  - that the worktree registration/contents and branch were removed;
  - that the empty directory could not be deleted because a process still
    likely uses it as its working directory;
  - remediation: stop processes such as MCP servers, terminals, language
    servers, or watchers using it, then delete the empty directory manually
    before reusing the slice id (SOWA rejects an existing worktree path on
    start).
- Call the helper at all three removeWorktree call sites:
  `finalizeCloseRemovalLocked`, `runDiscardFlow`, and
  `rollbackStartTransaction`.
- Wrap successful returns with the existing `attachWarnings(result, ctx)` in:
  - `closeSlice` (deleted result and record result);
  - `reconcileClosing`;
  - `teardownSlice` (including closing-flow deleted/record results; paths that
    do not remove a worktree have empty warnings and remain unchanged);
  - `discardSlice` (immediate and resumed `discarding` paths);
  - `recoverSlice` (every successful return path: rollback, closing flow,
    discard flow, and no-op returns);
  - `recoverStartPhases` (every successful return path, including rollback
    results and confirmed-active results).
- `handleSessionBoundary` is explicitly outside warning propagation: its
  return contract is `{}` or `{ blocked }` and the plugin guard has no warning
  output channel. A deferred removal auto-completed through that boundary
  leaves the documented empty-directory state without a rendered warning;
  there is no persisted record to revisit after successful cleanup, so the
  empty directory must be deleted manually after stopping the locking process.
- Do not attach warnings to thrown errors. Failed lifecycle operations keep
  their current error/state behavior. Existing successful results with no
  warnings must remain deep-equal to current outputs.
- Never write warnings into slice/sandbox records; no state schema or phase
  changes.
- **Deferred checkpoint rule:** when `removeWorktree` returns a non-empty
  `deferredDirectory`, do not mark the `worktreeRemoved` checkpoint true (and
  do not advance `branchRemoved`/related discard checkpoint fields that gate
  `removeWorktree`). Continue the remaining cleanup in the same operation and
  emit the warning. If later cleanup fails, the retry re-invokes
  `removeWorktree` because the checkpoint was not advanced: if the directory
  is still locked it returns deferred again and re-emits the warning on the
  successful retry; if the lock was released it removes the empty directory
  and no warning is emitted. Once `removeWorktree` returns without
  `deferredDirectory`, set `worktreeRemoved: true` as today.
- Existing records left in `closing_remove_worktree` by older versions with an
  unregistered empty locked directory recover through the same deferred path
  on `slice recover`, deleting branch and record and returning the warning.
- Start/resume warning behavior from S2 remains unchanged. If a failed start's
  rollback completes with a deferred empty directory, the rollback deletes the
  slice record and the start operation still throws its original error without
  warnings (per the failed-operation contract); there is no record left for
  later recovery, so the empty directory must be deleted manually after
  stopping the locking process. `recoverStartPhases` returns deferred warnings
  only when a prior rollback remained incomplete in `starting`/`rolling_back`
  (for example a later cleanup step failed after deferred removal) and
  `recoverStartPhases` completes that rollback successfully.

### 3. CLI and plugin rendering

- CLI `scripts/slice.mjs` already renders `result.warnings` for all lifecycle
  actions after `writeSliceResult`, including deleted results; verify with
  tests and do not change stdout/exit behavior.
- In `index.js`, update `formatSliceRecordResult` so `{ deleted: true }`
  results also append `Warning: <text>` lines from `result.warnings` before
  returning; keep existing non-deleted formatting and tool schemas unchanged.

### 4. Documentation

- `README.md`: document the Windows locked-worktree behavior in the slice
  lifecycle/troubleshooting area:
  - deferred empty-directory cleanup with a warning for already-deregistered
    empty directories, including manual cleanup guidance after stopping
    processes (MCP servers, terminals, language servers, watchers) and before
    reusing the slice id;
  - actionable `WORKTREE_REMOVE_FAILED` failure when the worktree is still
    registered or the directory cannot be removed and is not an empty real
    directory, with recovery via `slice recover --slice <id>` while state
    remains resumable;
  - note that the warning is transient and not persisted, and that a failed
    start rollback or `handleSessionBoundary` auto-continuation that defers an
    empty directory returns no warning (no record remains for later recovery),
    so the empty directory must be deleted manually after stopping the locking
    process.
- Update the existing lifecycle-warning paragraph in `README.md` so it no
  longer says warnings occur only for `slice start`/`slice resume`; include
  close/reconcile/recover/discard/teardown/recoverStartPhases results and
  plugin deleted-result warning rendering.
- Update `skills/sowa-config/references/schema.md` warning-scope paragraph
  (`Accepted warnings are plain strings...`) to distinguish image-policy
  warnings on start/resume from the broader transient lifecycle warnings
  (including deferred worktree cleanup on close/recover/discard/teardown) and
  deleted-result plugin rendering. Keep existing required contract tokens and
  do not add new ones unless a guard change is required.
- `skills/sowa-config/SKILL.md` and `assessment.md` do not need changes
  unless existing wording contradicts the updated warning scope.

### 5. Tests

- `tests/slice/git.test.mjs`:
  - use `mock.method(fs, 'rmSync', ...)` and `mock.method(childProcess,
    'spawnSync', ...)` (restoring in `t.after`) with `scripts/slice/git.mjs`
    calling the default `node:child_process` export's `spawnSync` to
    deterministically simulate removal/git failures;
  - forced removal when the path is unregistered and empty but `fs.rmSync`
    fails: returns deferred result, deletes branch, preserves empty directory;
    after removal is possible, a subsequent forced removal removes the
    directory and is idempotent;
  - forced removal when the unregistered directory is non-empty and
    `fs.rmSync` fails: throws `WORKTREE_REMOVE_FAILED` with actionable message
    and details (`sliceId`, `worktreePath`, `branch`, `error`, `causeCode`),
    leaves branch/path intact;
  - forced removal of an unregistered non-directory path (regular file or
    symlink) whose `fs.rmSync` succeeds preserves existing successful removal
    behavior; when its removal fails, throws actionable
    `WORKTREE_REMOVE_FAILED` (no deferral);
  - helper inspection errors (for example `lstat`/`readdir` failure) are
    treated as non-deferrable and produce actionable
    `WORKTREE_REMOVE_FAILED`;
  - deterministic git failure seam for failed `git worktree remove --force`
    re-check outcomes:
    - still registered -> throws actionable `WORKTREE_REMOVE_FAILED` with
      `causeCode: 'GIT_COMMAND_FAILED'`, leaves registration/branch intact;
    - deregistered + path missing -> prune and successful removal without
      error;
    - deregistered + empty directory -> attempts `fs.rmSync` fallback; fallback
      success completes removal normally, fallback failure takes the deferred
      path and deletes the branch;
  - include branch-deletion/`git worktree prune` failure propagation tests
    asserting existing git errors (`GIT_COMMAND_FAILED`) are preserved and not
    normalized;
  - add a Windows-only integration test (skipped elsewhere) using a child
    process holding its cwd in the worktree to reproduce the real Git partial
    removal behavior, asserting deferred success, branch deletion, empty
    directory, and cleanup after stopping the child;
  - keep existing clean/dirty/idempotent/no-force behavior tests passing.
- `tests/slice/lifecycle-close.test.mjs`,
  `tests/slice/lifecycle-ops.test.mjs`, and
  `tests/slice/lifecycle-start.test.mjs`:
  - fake `removeWorktree` returning a deferred result produces transient
    warnings on successful close/reconcile/recover/teardown/discard/
    recoverStartPhases results, deletes records, and leaves no warnings in
    persisted slice/sandbox records;
  - deferred removal does not set `worktreeRemoved: true`; if a later cleanup
    step fails, retry re-invokes `removeWorktree` and either re-emits the
    deferred warning (still locked) or completes without warning (lock
    released);
  - fake `removeWorktree` throwing `WORKTREE_REMOVE_FAILED` preserves the
    existing phase/checkpoint and resumable state, and a retry after success
    finishes cleanup;
  - existing-record recovery scenario with a deferred result finishes through
    `recoverSlice`;
  - `recoverStartPhases` returns deferred warnings only when a prior rollback
    remained incomplete and is completed successfully by recovery; failed
    operations still reject without returning warnings.
- `tests/slice/cli.test.mjs` and `tests/slice/plugin-slice.test.mjs`:
  - CLI close/recover deleted result with warnings writes `Warning: ...` to
    stderr and keeps stdout/exit code unchanged;
  - plugin deleted result with warnings appends `Warning: ...` lines while
    non-deleted/no-warning outputs stay unchanged.
- `tests/skills/contracts.test.mjs` only if README/schema contract
  expectations need updating; no new config/skill contract tokens are
  required.

## Acceptance Criteria

1. Forced `removeWorktree` on an already-deregistered empty real directory
   whose deletion fails returns
   `{ removedWorktree: true, removedBranch, deferredDirectory }`, deletes the
   branch, leaves state resumable, and does not throw; without a deferred
   directory the return shape is unchanged. Unregistered non-directory paths
   preserve existing successful `fs.rmSync` removal behavior.
2. Forced `removeWorktree` on a non-deferrable worktree-removal failure (still
   registered, non-empty directory, removal-failed non-directory path, or
   inspection/removal failure) throws `WORKTREE_REMOVE_FAILED` with slice id,
   worktree path, branch, underlying detail, cause code when available, and
   actionable stop-process / `slice recover --slice <id>` remediation.
   Non-force behavior/codes, successful non-directory removal, and
   branch-deletion/`git worktree prune` git error behavior remain unchanged.
3. Close, reconcile, recover, teardown-closing, discard, and
   `recoverStartPhases` lifecycle flows capture deferred directories as
   transient `warnings` on successful results, including
   `{ deleted: true, warnings: [...] }`; warnings are never written into
   persisted slice/sandbox records, and results with no warnings remain
   unchanged. Deferred removal does not set the `worktreeRemoved` checkpoint;
   retries re-run `removeWorktree`, re-emitting the warning if still deferred
   or removing the directory if unlocked.
4. Existing `closing_remove_worktree` records with a deregistered empty locked
   directory recover successfully and delete the branch/record with a warning;
   non-deferrable failures leave the record/phase intact and resumable with a
   clear error; a cleanup failure after deferred removal retries without losing
   the warning.
5. CLI stderr and plugin tool content render `Warning: ...` lines for lifecycle
   deleted/record results; stdout, exit codes, and tool schemas are unchanged.
6. README and schema warning-scope documentation describe the deferred warning,
   actionable failure, process culprits, manual empty-directory cleanup before
   slice-id reuse, and recovery command; tests cover deterministic
   deferred/fail-closed/non-directory/still-registered/branch-or-prune-error
   paths, cleanup-retry warning behavior, and a real Windows locked-cwd
   reproduction; `npm run check`, `npm test`, and `git diff --check` pass, with
   no live WSL/Podman/OpenCode host tests.

## Decisions Made (Architect Calls)

- Chosen approach: deferred cleanup only for `force: true`, unregistered +
  empty real directory; non-deferrable forced worktree-removal failures are
  actionable `WORKTREE_REMOVE_FAILED`.
- Existing successful `fs.rmSync` removal behavior for unregistered
  non-directory paths is preserved; only failed removal is normalized to
  actionable `WORKTREE_REMOVE_FAILED`.
- `removedWorktree: true` with `deferredDirectory` means Git registration and
  contents are removed; the empty directory entry remains and is reported by
  warning.
- Deferred removal does not advance the `worktreeRemoved` checkpoint; retries
  re-evaluate `removeWorktree` and re-emit the warning until the directory is
  actually deleted or cleanup completes. No new state field/queue is added.
- Branch deletion and `git worktree prune` failures propagate existing git
  errors; branch deletion runs in the deferred path because `git branch -D`
  succeeds with an empty locked directory.
- Warning delivery reuses S2 transient lifecycle `warnings` and CLI/plugin
  rendering; plugin deleted-result formatting is extended to include warnings;
  `recoverStartPhases` is included and `handleSessionBoundary` is explicitly
  out of scope due to no warning output channel.
- A failed start rollback or `handleSessionBoundary` auto-continuation that
  completes cleanup with a deferred empty directory returns no warning (the
  operation failed or the boundary has no warning channel, and no record
  remains); docs state the empty directory must be deleted manually.
- Deferred empty directory must be deleted manually before reusing the slice
  id because SOWA rejects an existing `.worktrees/<id>` path.
- `scripts/slice/git.mjs` uses the default `node:child_process` export and
  calls `childProcess.spawnSync` so tests can deterministically mock git
  commands with `mock.method`; no test-only DI API is added to
  `removeWorktree`.
- No persisted deferred cleanup queue, no process inspection/kill, no OpenCode
  host changes.
- Windows real-lock test is platform-skipped outside `win32`; deterministic
  tests cover the state-machine/error branches everywhere.

## Expected Not Verified

- Live OpenCode/MCP child process lifecycle and cwd behavior in the actual
  OpenCode V2 host are not verified by automated tests.
- Live CLI/plugin rendering in the OpenCode V2 host is not verified, including
  the absence of warning delivery through `handleSessionBoundary` auto-flows.
- Manual deletion of a deferred empty directory after the user stops the
  locking process is documented behavior, not automated end-to-end host
  verification.
