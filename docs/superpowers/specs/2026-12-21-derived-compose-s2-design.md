# Derived Compose S2: Full Lifecycle, Recovery, and Cleanup Design

## Context and Intent

Stage framing: `docs/superpowers/stages/2026-12-21-derived-compose-framing.md`
(locked; D1=A, D2=A, D3=A). S1 is implemented and verified: standard block-style
compose is transformed into a deterministic sibling derived file, locally
git-excluded, and used by start/health/rollback/close(volumes).

S2 makes the derived file and managed exclude entry survive the complete slice
lifecycle: resume (including missing/stale derived files and port
reallocation), abort, teardown, discard, closed-pending-teardown, crash
recovery, and plugin/CLI invocation paths. The original compose remains
untouched; the derived file and exclude entry are never committed.

Owner decisions for S2:

- Use one shared lifecycle ensure/refresh helper with per-phase cleanup
  checkpoints rather than minimal healing or fail-closed-only cleanup.
- If the original compose is missing or invalid during a non-resume lifecycle
  operation, fail closed with an actionable error even when an existing derived
  file is present; do not fall back to a possibly stale derived file.
- Preserve the derived file and exclude entry while the worktree is retained;
  remove them when the worktree is removed (rollback, close volumes, discard,
  teardown `--volumes` on `closed_pending_teardown`).

## Goals

- Add a shared lifecycle derived-compose ensure/refresh operation that
  re-analyzes the worktree original compose, validates logical ports against
  the recorded sandbox `portMap`, ensures the local exclude entry under the
  existing repo-local lock, and writes the derived file only when missing or
  different from deterministic derived content.
- Use that operation before every lifecycle compose command (`start`,
  `waitForHealth`, `stopSandbox` in resume, close, abort, teardown, discard,
  and rollback).
- Make resume regenerate missing derived ownership and refresh missing or stale
  derived files; fail closed with `COMPOSE_PORTS_MISMATCH` on logical-port
  drift; keep legacy tokenized compose without a derived record working via
  the original compose path.
- Make resume after destroyed/absent sandbox allocation reallocate host port
  values while derived content stays unchanged (derived uses logical-port
  tokens; only managed env values change).
- Extend exclude/file cleanup to discard and to every worktree-removal path,
  with explicit idempotent checkpoints and recovery sequencing.
- Keep worktree cleanliness gates, session-return ordering, merge guards, and
  sandbox command contracts unchanged.
- Cover plugin and CLI invocation paths through the shared lifecycle functions
  with mocked WSL/Podman/portproxy/session boundaries.

## Non-Goals

- Parser/transformer feature expansion beyond S1 bugfixes.
- Changing `scripts/slice/compose.mjs`, `scripts/slice/git.mjs`, or
  `scripts/slice/sandbox.mjs` public contracts unless a concrete S2 bug is
  found.
- Updating `skills/sowa-config`, `README.md`, contract guards, config schema,
  portproxy helper protocol, `slice exec`, or plugin tool schemas/descriptions.
- Changing the lifecycle phase state machine, session-return ordering, merge
  detection, or worktree cleanliness gates.
- Modifying the consumer's original compose on disk.
- Live WSL Podman/portproxy/session-move verification.

## Constraints and Verified Facts

- SOWA is pure ESM JavaScript with zero runtime dependencies; Node.js `>=20`;
  permanent checks are `npm run check` and `npm test` (`AGENTS.md`).
- `deriveCompose({ root, composeFile, projectName })` is pure, fail-closed,
  deterministic, and returns
  `{ logicalPorts, composeAbs, baseDir, derivedRel, derivedAbs,
  interpolatedVars, requiresDerivation, content }`.
- `ensureLocalExclude(root, derivedRel)` and `removeLocalExclude(root,
  derivedRel)` are idempotent and operate on the shared
  `<git-common-dir>/info/exclude`; `removeLocalExclude` rewrites only when the
  exact entry/block changes.
- `withLocalExcludeLock` acquires `paths.locksDir/local-exclude.lock` through
  `ctx.state.withLock`; the slice lock remains outermost.
- `buildComposeCommand` selects `sandboxRecord.derivedComposeFile` before
  `sandboxRecord.composeFile` before config; managed env comes from
  `sandboxRecord.projectName`/`portMap`, so host port reallocation changes env
  values only.
- `validateResumeSandboxPreflight` already validates compose, D1 `.env`, and
  `COMPOSE_PORTS_MISMATCH` against a present `sandboxRecord.portMap`; it does
  not refresh derived content or create missing derived records.
- `cleanupDerivedComposeExclude` currently resolves ownership from slice or
  sandbox records, removes the derived file only for SOWA-owned entries,
  removes the exclude entry only when no other slice/sandbox record references
  the same normalized path, and is used by rollback and close(volumes).
- `discard` currently removes the worktree without calling exclude cleanup.
- `abort`, `teardown`, `close` containers/none, and `closed_pending_teardown`
  retain worktree/branch/slice state; `close` volumes, discard, rollback, and
  teardown `--volumes` on `closed_pending_teardown` remove the worktree.
- `docs/` stays untracked; task commits include only files listed per task.

## Approaches Considered

- **Shared lifecycle ensure/refresh helper + per-phase checkpoints (chosen):**
  one code path validates/refreshes the derived file before compose commands;
  resume heals missing/stale state and records ownership; cleanup is
  checkpointed on worktree-removal paths. Predictable, testable across every
  phase, and keeps derived content aligned with the original compose.
- **Minimal healing:** regenerate only missing files on resume/rollback/stop,
  without stale refresh outside resume. Rejected because stale derived content
  can drift from original compose and recorded logical ports before podman
  executes, leaving failures at the runtime boundary.
- **Fail-closed outside resume:** keep missing-derived failures for
  close/abort/teardown/discard. Rejected because S2 requires full lifecycle
  survival and idempotent cleanup.
- **Fallback to existing derived when original compose is invalid on non-resume
  cleanup:** rejected by owner decision; fail closed with an actionable error
  and retain the recoverable phase so the owner can restore the compose file
  and retry.

## Design

### 1. Shared lifecycle derived-compose helper (`scripts/slice/lifecycle.mjs`)

Add an internal shared operation used by resume, close, abort, teardown,
discard, and rollback. It is not a new public module export unless needed for
DI; it uses existing `ctx.compose`, `ctx.git`, `ctx.state`, and
`withLocalExcludeLock`.

Inputs:

- `mainRoot`, `paths`, `sliceId`, `record`, `sandboxRecord` (may be null),
  `worktreePath`, `operation` label.
- Optional explicit `projectName` (resume uses recorded
  `sandboxRecord.projectName` before destroying a destroyed record; otherwise
  `ctx.config.composeProjectName(sliceId, mainRoot)`).
- Optional ownership persistence callbacks/hooks so callers can checkpoint
  slice/sandbox records at the required moments.

Behavior:

1. Resolve `composeFile` from non-empty `sandboxRecord.composeFile`, else
   `record.config.sandbox.composeFile`/`compose_file`. Missing/invalid config
   fails closed as before.
2. Resolve a recorded derived path:
   - `sandboxRecord.derivedComposeFile` when non-empty (the authoritative
     signal that the stack runs a derived compose file);
   - `record.derivedComposeFile` when non-empty is slice ownership/cleanup
     metadata and, when derivation is needed, the expected derived path.
   A present recorded path that is not canonical repo-relative POSIX fails
   with `COMPOSE_DERIVED_PATH_CONFLICT` with field details.
3. Run `validateCompose({ root: worktreePath, composeFile })` first. This
   re-analyzes the current original compose and yields
   `logicalPorts`/`requiresDerivation`/`derivedRel` without building derived
   content. Determine:
   `needsDerived = sandboxHasDerivedRecord || validation.requiresDerivation`.
   If false, this is a legacy tokenized compose with no sandbox derived
   record: return `{ used: false }` without calling `deriveCompose`, and do
   not create/refresh any file, exclude entry, or record field. A slice
   `derivedComposeFile` alone does not force legacy mode onto the derived
   path. This preserves legacy records even when their literal
   `container_name` would fail derived-length validation.
4. When `needsDerived` is true, run
   `deriveCompose({ root: worktreePath, composeFile, projectName })` to build
   deterministic content and validate derived `container_name` length.
5. Validate the derived result via the existing result validation; require
   `derivedAbs` inside `worktreePath`. If a recorded derived path exists
   (`sandboxRecord` or, when `needsDerived`, slice record) and does not equal
   the computed `derivedRel` (normalized, case-insensitive on `win32`), throw
   `COMPOSE_DERIVED_PATH_CONFLICT` with expected/actual paths.
6. When `sandboxRecord` is an object, validate its port allocation before any
   mutation:
   - `sandboxRecord.portMap` must be a plain object with canonical numeric
     keys `1..65535` and integer host values `1..65535`; otherwise fail with
     `SANDBOX_INVALID_RECORD`/`SANDBOX_INVALID_PORT_MAP` (consistent with
     sandbox/resume validation);
   - compare sorted logical-port keys with `derived.logicalPorts` (or
     validation logical ports when identical); on mismatch throw
     `COMPOSE_PORTS_MISMATCH` with `recordedPorts` and `composePorts` before
     any mutation.
7. Reject a derived path tracked on the slice branch/HEAD before mutation:
   use `ctx.git.isTrackedAtRef(mainRoot, record.branch, derivedRel)` when a
   branch is present, else `ctx.git.isTrackedAtHead(worktreePath,
   derivedRel)`; throw `COMPOSE_DERIVED_PATH_CONFLICT`.
8. Inspect `derivedAbs` with `lstat` before persisting ownership or installing
   exclude:
   - absent: SOWA will create it;
   - existing regular file: allowed only when the path is already SOWA-owned
     (a recorded derived path exists, or start/resume `derivedComposeWritten`
     is true, or the sandbox record carries this `derivedComposeFile`); an
     existing unowned regular file fails with
     `COMPOSE_DERIVED_PATH_CONFLICT` and is never overwritten;
   - directory/symlink/other: fail with `COMPOSE_DERIVED_PATH_CONFLICT`.
9. Persist ownership before exclude install:
   - always ensure the slice record carries `derivedComposeFile: derivedRel`
     before installing exclude (when missing);
   - on resume always persist `cleanup.resume.derivedComposePrepared: true`
     at this point, even when `record.derivedComposeFile` already existed;
   - other operations with an existing sandbox record record ownership in
     that sandbox record after successful write; the slice record still gets
     `derivedComposeFile` before exclude install.
10. Under `withLocalExcludeLock`, call
    `ctx.git.ensureLocalExclude(worktreePath, derivedRel)`.
11. Write the derived file only when missing or different:
    - absent: exclusive create (`wx`) with `derived.content` via the existing
      exclusive-write helper;
    - existing owned regular file with identical UTF-8 content: leave the
      file untouched;
    - existing owned regular file with different content: unlink then
      exclusive create. Unlink failure is wrapped as
      `COMPOSE_DERIVED_WRITE_FAILED` with `{ path, causeCode?, error }` (no
      raw filesystem error leaks past the contract). If write fails after
      open, best-effort unlink the partial file and throw
      `COMPOSE_DERIVED_WRITE_FAILED`.
12. Verify `getDirty(worktreePath)` does not report `derivedRel`; otherwise
    throw `COMPOSE_DERIVED_NOT_IGNORED`. Other dirty paths are allowed here;
    phase-specific cleanliness gates still run separately.
13. Caller checkpoints:
    - resume: `cleanup.resume.derivedComposeWritten: true` after successful
      ensure;
    - sandbox record update: when an existing sandbox record lacks
      `derivedComposeFile`, write it with the derived path before any
      `waitForHealth`/`startSandbox`/`stopSandbox` call; fresh allocation
      passes `derivedComposeFile` to `allocateSandbox`.
14. Return `{ used: true, derivedRel, content, changed, requiresDerivation }`
    plus an updated sandbox-record copy when applicable.

Error wrapping:

- `COMPOSE_PORTS_MISMATCH` and `COMPOSE_DERIVED_PATH_CONFLICT` always propagate
  unchanged for every operation, including rollback.
- Resume preflight keeps S1 error codes (`COMPOSE_*` from compose validation,
  `COMPOSE_DOTENV_MANAGED_KEY`, `COMPOSE_INVALID_RESULT`,
  `COMPOSE_PORTS_MISMATCH`, `COMPOSE_DERIVED_PATH_CONFLICT`). Derived
  refresh/write/exclude failures during resume propagate their concrete codes
  (`GIT_LOCAL_EXCLUDE_FAILED`, `COMPOSE_DERIVED_WRITE_FAILED`,
  `COMPOSE_DERIVED_NOT_IGNORED`, compose/derive codes).
- Non-resume lifecycle callers (`rollback`, `close`, `abort`, `teardown`,
  `discard`) wrap other ensure/refresh failures (including missing/invalid
  original compose) in `COMPOSE_DERIVED_REGENERATION_FAILED` with message
  naming the operation, slice, path, and recovery command, and details
  `{ sliceId, path, operation, causeCode?, error }`. State remains in the
  current recoverable phase/checkpoint and no compose command is invoked.
  Rollback keeps the S1 `COMPOSE_DERIVED_REGENERATION_FAILED` behavior and
  message shape extended with the operation label for non-mismatch,
  non-conflict errors.
- Logical-port drift is fail-closed for every lifecycle operation that runs
  the shared helper, including destructive operations. The actionable error
  tells the owner to restore the original compose to the recorded logical
  ports (or restore the compose file in the worktree) and retry; this avoids
  running `down`/`down -v` against a derived file whose tokens no longer match
  the recorded env `portMap`.

### 2. Resume

`validateResumeSandboxPreflight` keeps its S1 validation order and behavior:

- runtime/helper preflight, compose validation in the worktree, D1 `.env`
  policy, invalid-result checks, and `COMPOSE_PORTS_MISMATCH` against an
  existing `sandboxRecord.portMap` (including a `destroyed` record, before any
  cleanup).
- Add a check that an existing `sandboxRecord.derivedComposeFile` (when
  present) matches the computed `derivedRel` from the selected compose file;
  mismatch fails `COMPOSE_DERIVED_PATH_CONFLICT` before mutation.

`ensureResumeStackLocked`:

1. Keep phase checks and worktree resolution.
2. Run resume preflight. Capture
   `projectName = sandboxRecord.projectName` (when non-empty) or
   `composeProjectName(sliceId, mainRoot)`.
3. Run the shared helper before destroying a destroyed sandbox record, before
   allocation, and before start/health:
   - derivation is needed when the sandbox record already has
     `derivedComposeFile` or `validateCompose` reports
     `requiresDerivation: true`; create/refresh the derived file, persist
     ownership/checkpoints, and attach `derivedComposeFile` to the sandbox
     record;
   - if the sandbox record has no `derivedComposeFile` and
     `requiresDerivation` is false (legacy tokenized compose, including
     literal `container_name`), skip derived creation even when the slice
     record still carries `derivedComposeFile` metadata, and use the original
     compose path.
4. S1 `COMPOSE_DERIVED_RECORD_MISSING` is removed for standard compose: a
   missing derived record or missing derived file is healed on resume. Legacy
   tokenized compose without a derived record still resumes via original.
5. After successful derived ensure:
   - destroyed sandbox record: release allocation and delete sandbox record as
     before;
   - existing non-destroyed sandbox record: update its `derivedComposeFile`
     when added and persist before health/start;
   - absent sandbox record (or after destroyed cleanup): allocate fresh
     sandbox with current `logicalPorts` and `derivedComposeFile` when used,
     persist the allocation record, then start/wait.
6. Port reallocation: fresh allocation may assign new host port values for
   the same logical ports; derived content remains unchanged because it uses
   `${SOWA_HOST_PORT_<logical>:?<message>}` tokens and baked project-scoped
   `container_name`. New env values come from the new sandbox record's
   `portMap`.
7. Resume checkpoint `cleanup.resume`:
   - `derivedComposePrepared: true` is persisted before exclude install on
     every resume that uses derived compose, even when the slice record
     already had `derivedComposeFile`;
   - `derivedComposeWritten: true` after successful derived ensure;
   - existing `step`, `sandboxReady`, `portproxySynced`, `sessionConfirmed`,
     `sessionId` fields keep their meaning; `step: 'stack_ready'` stays last
     before portproxy sync confirmation.
8. Failure before stack mutation leaves slice phase unchanged and makes no
   start/health/allocate calls (a destroyed record is not released until
   derived ensure succeeds).

### 3. Lifecycle repair before compose commands

Invariant: the derived file and managed exclude entry live as long as the
slice worktree exists. They are preserved for abort, teardown (without final
worktree removal), close containers/none, and `closed_pending_teardown`; they
are removed only when the worktree is removed (rollback, close volumes,
discard, teardown `--volumes` on `closed_pending_teardown`). Because the
exclude entry stays installed, retained worktrees stay clean.

Before every compose command that needs derived compose (`waitForHealth`,
`startSandbox`, `stopSandbox`), when a sandbox record exists and derivation is
needed, call the shared ensure/refresh helper with the recorded project name
and persist an updated sandbox record if `derivedComposeFile` was added. If
the original compose is missing/invalid, fail closed even if a derived file
exists. If the record is legacy (`requiresDerivation: false`, no sandbox
derived record), use the original compose path and do not create derived/
exclude state.

Before the worktree cleanliness gates in close preparation, active-merge
reconciliation, and discard without `--force`, when `sandboxEnabled === true`
and the worktree exists, call the shared ensure/refresh helper first so a lost
local exclude entry is repaired before `getDirty` runs. The `getDirty`
predicate itself is unchanged; worktrees with real uncommitted changes still
fail `WORKTREE_DIRTY`. The helper only writes ignored derived/exclude state,
and unchanged derived content produces no file write.

#### Close

- `prepareActiveCloseLocked`:
  - keep existing record validation, worktree/main cleanliness gates, branch
    and merge-state checks, tracked-derived guard, and sandbox status checks;
  - after record field validation and before the worktree cleanliness gate,
    when `sandboxEnabled === true` and the worktree exists, ensure/refresh the
    derived compose (using the current sandbox record when present) so a lost
    exclude entry is repaired before `getDirty`;
  - after reading the running sandbox record and before `waitForHealth` and
    merge, ensure/refresh the derived compose again as needed; use the updated
    sandbox record for health checks;
  - if ensure fails, fail closed with slice phase `active`, no merge, no stop;
  - a missing/stale derived file or lost exclude entry with a valid original
    compose is regenerated and close proceeds (replaces S1 fail-closed-on-
    missing behavior).
- `advanceCleanupLocked` (also used by `reconcileClosing`, `recoverSlice`, and
  `teardown --volumes` on `closed_pending_teardown`):
  - before `stopSandbox` for `volumes` when status is not `destroyed`, and for
    `containers` when status is not `stopped`, ensure/refresh derived compose
    and update the sandbox record; then stop and checkpoint;
  - failure leaves the closing phase/checkpoint intact for retry.
- `finalizeCloseRemovalLocked`:
  - after worktree removal (including when `worktreeRemoved` is already
    checkpointed), run `cleanupDerivedComposeExclude` with `mainRoot` and the
    slice record; the sandbox record may already be deleted (`null`), and the
    cleanup must rely on the slice record `derivedComposeFile` and
    start/resume written checkpoints rather than a persisted sandbox snapshot;
    then checkpoint `cleanup.close.derivedComposeCleaned: true`;
  - then delete docs backup and slice state as before; cleanup failure
    propagates and leaves `closing_remove_worktree` for retry.
- `reconcileActiveCompletedMergeLocked`:
  - after merge detection and before the worktree cleanliness gate, when
    `sandboxEnabled === true` and the worktree exists, ensure/refresh the
    derived compose so a lost exclude entry is repaired before `getDirty`;
  - keep existing worktree/main cleanliness gates, tracked-derived guard, and
    transition to `closing_merged`; ensure failure leaves phase `active` with
    no closing transition.
- `containers`/`none` modes preserve worktree, derived file, and exclude entry
  in `closed_pending_teardown`.

#### Abort

- `runAbortFlow` after session confirmation:
  - mode `volumes`: if a sandbox record exists and status is not `destroyed`,
    ensure/refresh derived compose before `stopSandbox('volumes')`; update the
    sandbox record before stopping; then existing stop/release/delete/
    portproxy checkpoints apply. Worktree, slice record, derived file, and
    exclude entry are retained;
  - mode `containers`: if status is not `stopped`, ensure/refresh derived
    compose before `stopSandbox('containers')`; update record; retain sandbox
    record/volumes/worktree/derived/exclude;
  - mode `none`: no compose command; retain all state including derived/exclude;
  - failure in ensure/stop leaves phase `aborted` with the existing abort
    checkpoints; repeated `abortSlice` retries ensure idempotently.

#### Teardown

- `teardownStackLocked`:
  - `volumes`: if sandbox record exists and status is not `destroyed`,
    ensure/refresh derived before stop, update record, stop `volumes`, clear
    portproxy, release allocation, delete sandbox record. For `active`/
    `aborted` slices, keep slice record/worktree/branch/derived/exclude;
  - `containers`: if sandbox record exists and status is not `stopped`,
    ensure/refresh derived before stop, update record, stop `containers`,
    clear portproxy, keep sandbox record/volumes/worktree/derived/exclude;
  - `closed_pending_teardown` with `--volumes` transitions to closing cleanup
    and uses close ensure/finalize cleanup to remove worktree, derived file,
    and unshared exclude entry;
  - `closed_pending_teardown` without `--volumes` stops containers and keeps
    worktree/derived/exclude/records;
  - failures leave the current phase/checkpoint for retry via `teardownSlice`
    or `recoverSlice`.

#### Discard

- Pre-phase dirty check without `force` keeps its predicate unchanged. Before
  `getDirty`, when `sandboxEnabled === true` and the worktree exists, call the
  shared ensure/refresh helper so a lost exclude entry is repaired; real
  uncommitted changes still fail `WORKTREE_DIRTY`. `force` bypasses the dirty
  check.
- `runDiscardFlow`:
  - when a sandbox record exists and status is not `destroyed`, ensure/refresh
    derived compose before `stopSandbox('volumes')`; update sandbox record;
    then stop and keep existing portproxy/release/delete-sandbox checkpoints;
  - after worktree removal (including when `worktreeRemoved` is already
    checkpointed), run `cleanupDerivedComposeExclude` with `mainRoot` and the
    slice record (tolerating a deleted sandbox record; an in-memory sandbox
    snapshot may be passed when still available); checkpoint
    `cleanup.discard.derivedComposeCleaned: true`;
  - then delete docs backup and slice state as before;
  - cleanup/ensure failures propagate and leave phase `discarding` with
    checkpoints for retry; shared exclude entries are preserved;
  - worktree removal deletes the derived file with the worktree.

#### Rollback

- `ensureDerivedComposeForRollback` uses the shared helper for a non-destroyed
  sandbox record when derivation is needed: regenerates missing and refreshes
  stale derived content, updates sandbox record, and fails leaving phase
  `rolling_back` without calling `down`. Non-mismatch/non-conflict failures
  are wrapped as `COMPOSE_DERIVED_REGENERATION_FAILED`;
  `COMPOSE_PORTS_MISMATCH` and `COMPOSE_DERIVED_PATH_CONFLICT` propagate
  unchanged.
- After worktree removal and docs restore, run
  `cleanupDerivedComposeExclude` with the slice record and any in-memory
  sandbox snapshot; then checkpoint
  `cleanup.rollback.derivedComposeCleaned: true`; then delete slice state.
  Cleanup is idempotent on retry.

### 4. Cleanup helper and ownership

Extend `cleanupDerivedComposeExclude` for reuse by rollback, close volumes,
discard, and teardown closed-pending volumes:

- Resolve `derivedRel` from slice record `derivedComposeFile`, else an
  in-memory sandbox record snapshot `derivedComposeFile` when one is still
  available, else config `deriveComposePath` fallback for exclude cleanup only
  when `sandboxEnabled === true`. Missing/invalid candidates are skipped
  tolerantly for cleanup so state can still be removed. Callers must tolerate
  `sandboxRecord: null` (for example after close/discard already deleted the
  sandbox record); crash recovery relies on slice record fields and written
  checkpoints, not on a persisted sandbox snapshot.
- File removal (when `worktreePath` is provided and still exists) is allowed
  only when ownership is established:
  - `record.cleanup.start.derivedComposeWritten === true`, or
  - `record.cleanup.resume.derivedComposeWritten === true`, or
  - an in-memory `sandboxRecord` snapshot is an object with a valid
    `derivedComposeFile`.
  Remove only a regular file at the recorded derived path (tolerate `ENOENT`);
  never remove a file when only the config fallback supplied the path, and do
  not unlink symlinks/directories (leave unexpected entries untouched; the
  worktree removal path handles the directory tree).
- Exclude removal:
  - under `withLocalExcludeLock`, check other slice records and sandbox
    records (excluding current `sliceId`) for the same normalized
    `derivedComposeFile`; if any reference remains, keep the entry;
  - otherwise call `ctx.git.removeLocalExclude(mainRoot, derivedRel)`; use
    `mainRoot` even after worktree removal;
  - failures propagate fail closed; retries are idempotent because remove is
    idempotent.
- Cleanup is called on every finalization pass when the cleanup checkpoint is
  not true; if cleanup succeeded but the process crashed before checkpointing,
  rerunning cleanup is safe and idempotent.

### 5. Checkpoint layout and recovery sequencing

Keep existing phase/step fields and top-level record layout. Add only:

- `cleanup.resume.derivedComposePrepared: true` — persisted before exclude
  install on every resume that uses derived compose, even when slice record
  `derivedComposeFile` already existed.
- `cleanup.resume.derivedComposeWritten: true` — after derived ensure/write
  and worktree-cleanliness check succeed.
- `cleanup.rollback.derivedComposeCleaned: true` — after rollback exclude/file
  cleanup succeeds, before slice state deletion.
- `cleanup.close.derivedComposeCleaned: true` — after close finalization
  cleanup succeeds, before docs backup/slice state deletion.
- `cleanup.discard.derivedComposeCleaned: true` — after discard exclude/file
  cleanup succeeds, before docs backup/slice state deletion.

Abort and retained-teardown paths need no new cleanup fields: they never remove
the derived file/exclude while the worktree is retained; ensure/refresh before
stop is idempotent and existing `cleanup.abort`/`cleanup.teardown` stop
checkpoints drive retries.

Recovery sequencing:

- Resume: preflight -> ensure derived (persist ownership/prepared, ensure
  exclude, write/refresh, verify not dirty, checkpoint written) -> destroyed
  sandbox cleanup -> update/allocate sandbox -> start/health -> portproxy sync
  -> `stack_ready`.
- Close volumes: prepare active (ensure derived before health) -> merge ->
  `closing_cleanup` (ensure before stop) -> portproxy/allocation/sandbox
  cleanup -> session return if bound -> `closing_remove_worktree` (remove
  worktree if needed, cleanup derived/exclude checkpoint, docs backup delete,
  state delete).
- Close containers/none: ensure before health/stop -> session return if bound
  -> `closed_pending_teardown` preserving worktree/derived/exclude.
- Abort: session return -> stop with ensure if needed -> checkpoints ->
  `cleanupComplete` preserving worktree/derived/exclude.
- Teardown: closed-pending volumes uses close cleanup sequence; active/aborted
  or closed-pending containers stops with ensure if needed and preserves
  worktree/derived/exclude.
- Discard: dirty gate -> `discarding` -> stop with ensure if needed ->
  portproxy/release/delete sandbox -> remove worktree -> cleanup
  derived/exclude checkpoint -> docs backup delete -> state delete.
- Rollback: session return -> stop with ensure if needed -> release/delete
  sandbox -> remove worktree -> restore docs -> cleanup derived/exclude
  checkpoint -> state delete.
- `recoverSlice`, `recoverStartPhases`, and `handleSessionBoundary` inherit
  these sequences through rollback/closing/discard flows; they must not delete
  slice state before derived/exclude cleanup succeeds.

Lock order remains slice lock outermost and local-exclude lock inside it.

### 6. Failure Handling Summary

| Situation | Behavior |
|---|---|
| Resume standard compose with no derived record/file | Regenerate derived, persist slice/sandbox record ownership and resume checkpoints, refresh before start/health; no `COMPOSE_DERIVED_RECORD_MISSING` for valid standard compose. |
| Resume legacy tokenized compose without sandbox derived record | Use original compose path; no derived file/exclude/record field created even when slice record carries `derivedComposeFile` metadata. |
| Resume destroyed/absent sandbox allocation | Fresh allocation with new host port values; derived content unchanged; managed env uses new `portMap`. |
| Logical ports differ from recorded `portMap` | `COMPOSE_PORTS_MISMATCH` before mutation/stop for resume and every lifecycle operation using the helper; actionable message tells owner to restore original compose ports and retry. |
| Invalid/missing `sandboxRecord.portMap` | Fail closed (`SANDBOX_INVALID_RECORD`/`SANDBOX_INVALID_PORT_MAP`) before any mutation. |
| Missing or stale derived file on resume/close/abort/teardown/discard/rollback | Re-derive from worktree original compose; ensure exclude; write only if missing/changed; compose command proceeds with valid original compose. |
| Original compose missing/invalid during non-resume lifecycle cleanup | Fail closed (`COMPOSE_DERIVED_REGENERATION_FAILED`) even if a derived file exists; state remains recoverable; no compose command runs. |
| Derived path tracked on branch/HEAD | `COMPOSE_DERIVED_PATH_CONFLICT` before write/merge. |
| Existing unowned or non-regular entry at derived path | `COMPOSE_DERIVED_PATH_CONFLICT`; never overwrite/unlink user entry. |
| Exclude entry missing/lost | Re-ensured under local-exclude lock before write/use and before close/reconcile/discard cleanliness gates; worktree remains clean; ensure failure propagates. |
| Unlink failure during stale refresh | Wrapped as `COMPOSE_DERIVED_WRITE_FAILED` with cause details; no raw filesystem error leaks. |
| Cleanup failure after worktree removal | Propagate error; state remains `rolling_back`/`closing_remove_worktree`/`discarding` with checkpoint for retry. |
| Another slice/sandbox record references same derived path | Exclude entry preserved until no other record references it. |
| Abort/teardown/close containers/none retain worktree | Derived file and exclude entry preserved; worktree stays clean. |
| Close volumes/discard/teardown closed-pending volumes/rollback remove worktree | Derived file removed with worktree; exclude entry removed if unshared. |
| Crash after cleanup before state/checkpoint deletion | Retry reruns idempotent cleanup or skips when checkpointed; state deletion happens only after cleanup success. |

## Acceptance Criteria

1. A shared lifecycle derived ensure/refresh path re-analyzes the worktree
   original compose, validates `sandboxRecord.portMap` shape/values and
   logical ports before mutation, rejects tracked/unowned/non-regular derived
   paths, ensures local exclude under the repo-local lock, writes only
   missing/different derived content (wrapping unlink/write failures as
   `COMPOSE_DERIVED_WRITE_FAILED`), verifies worktree cleanliness, persists
   ownership before exclude install, and is used before every lifecycle
   compose command.
2. Resume re-analyzes current compose, refreshes missing/stale derived files,
   regenerates missing derived ownership for standard compose, and no longer
   fails with `COMPOSE_DERIVED_RECORD_MISSING` for valid standard compose;
   legacy tokenized compose without a sandbox derived record still uses the
   original compose path even when the slice record carries
   `derivedComposeFile` metadata. Resume persists
   `cleanup.resume.derivedComposePrepared` before exclude install and
   `cleanup.resume.derivedComposeWritten` after success on every derived
   resume, updates the sandbox record with `derivedComposeFile`, makes no
   stack calls on preflight/refresh failure, and fails with
   `COMPOSE_PORTS_MISMATCH` on logical-port drift before mutation.
3. Resume after destroyed/absent sandbox allocation reallocates host port
   values while derived content stays unchanged and managed compose env uses
   the new `portMap`; resume of running/stopped/stopped-by-abort sandboxes
   refreshes derived before health/start.
4. Close ensures/refreshes derived before health checks and before stop in
   volumes/containers cleanup, including recovery from closing phases;
   close preparation and active-merge reconciliation repair a lost exclude
   entry before the unchanged worktree cleanliness gate; missing/stale derived
   or lost exclude with valid original compose no longer blocks close;
   invalid/missing original compose fails closed leaving phase `active` with
   no merge/stop; `containers`/`none` preserve worktree/derived/exclude;
   `finalizeCloseRemovalLocked` cleans derived/exclude even when
   `worktreeRemoved` is already checkpointed and even when the sandbox record
   is already deleted (`sandboxRecord: null`), records
   `cleanup.close.derivedComposeCleaned`, preserves shared exclude entries,
   and retries idempotently.
5. Abort volumes/containers ensures/refreshes derived before stop, retries
   idempotently after ensure/stop failure, and preserves worktree/derived/
   exclude for all abort modes; abort volumes still removes sandbox record/
   allocation and abort containers/none retain configured state.
6. Teardown active/aborted/closed-pending containers ensures/refreshes derived
   before stop and preserves worktree/derived/exclude; teardown `--volumes` on
   `closed_pending_teardown` removes stack, worktree, branch, derived file,
   unshared exclude entry, and records idempotently; teardown failures keep
   checkpoints for retry.
7. Discard repairs a lost exclude entry before the unchanged non-force
   cleanliness gate, ensures/refreshes derived before `down -v`, cleans
   derived/exclude after worktree removal (including already-checkpointed
   `worktreeRemoved` and deleted sandbox records), records
   `cleanup.discard.derivedComposeCleaned`, preserves shared exclude entries,
   keeps dirty-worktree/force gates unchanged, and retries idempotently after
   ensure/stop/cleanup failure.
8. Rollback regenerates missing/refreshes stale derived before `down`,
   preserves S1 `COMPOSE_DERIVED_REGENERATION_FAILED` fail-closed behavior
   with `rolling_back` kept on failure for non-mismatch/non-conflict errors
   (while `COMPOSE_PORTS_MISMATCH`/`COMPOSE_DERIVED_PATH_CONFLICT` propagate
   unchanged), records `cleanup.rollback.derivedComposeCleaned`, and retries
   cleanup idempotently through
   `recoverStartPhases`/`recoverSlice`/`handleSessionBoundary`.
9. Crash recovery tests cover interrupted resume, rollback, closing cleanup,
   `closing_remove_worktree`, discard, and closed-pending teardown cleanup:
   state is never deleted before derived/exclude cleanup succeeds, retries
   remove or preserve derived/exclude exactly per the worktree-retention
   invariant, and retained worktrees remain clean (`getDirty` empty).
10. Plugin tools (existing `sowa_slice_resume`, `sowa_slice_close`,
    `sowa_slice_abort`, `sowa_slice_discard`, `sowa_slice_recover`; there is
    no plugin teardown tool) and CLI actions (`resume`, `close`, `abort`,
    `discard`, `recover`, `teardown`) exercise the shared lifecycle derived
    behavior with mocked WSL/Podman/portproxy/session boundaries through
    existing injection hooks (`deps.lifecycle`/`lifecycleDeps` for plugin;
    `options.<lifecycleFn>` test injection delegating to real lifecycle for
    CLI). No production plugin tool schema/forwarding or CLI dispatch/forwarding
    contract changes.
11. Unit tests cover all matrix cases above, including checkpoint snapshots,
    failure injections, port drift on resume and non-resume operations,
    invalid `portMap`, unlink failure, lost-exclude healing before close/
    reconcile/discard gates, and non-regular cleanup entries left untouched;
    existing tests are updated only where S1 expectations intentionally change
    (close missing-derived regeneration and resume missing-record
    regeneration), while legacy-resume tests keep passing unchanged;
    `npm run check`, `npm test`, and `git diff --check` pass.
12. No changes to `skills/sowa-config`, `README.md`, `.sowa/config.json`
    schema, portproxy helper, plugin tools, `slice exec`, or the S1 compose/
    git/sandbox public contracts unless an S1 bugfix is required; live WSL
    Podman/portproxy/session-move behavior remains `Not verified`.
