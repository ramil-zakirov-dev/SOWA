# Derived Compose S1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Generate a per-slice derived compose file from the consumer's standard `docker-compose.yml` on the fly, keep it locally git-excluded, and use it for the S1 slice start/health/rollback/close(volumes) lifecycle without modifying the original compose.

**Architecture:** `scripts/slice/compose.mjs` gains a zero-dependency fail-closed analyzer/transformer and D1 `.env` policy; `scripts/slice/git.mjs` gains managed multi-entry info/exclude helpers and ref tracking check; `scripts/slice/sandbox.mjs` stores/uses `derivedComposeFile` in the sandbox record; `scripts/slice/lifecycle.mjs` wires derivation, ownership checkpoint, exclude/write/cleanup, rollback regeneration, close(volumes) cleanup, tracked-derived merge guard, and S1 fail-closed resume.

**Tech Stack:** Node.js >=20 ESM, zero runtime dependencies, `node:test`, `node:fs`, `node:path`, `node:child_process`, mocked WSL/Podman/portproxy boundaries.

**Spec:** `docs/superpowers/specs/2026-12-21-derived-compose-s1-design.md`
**Stage framing:** `docs/superpowers/stages/2026-12-21-derived-compose-framing.md`

## Global Constraints

- SOWA stays pure ESM JavaScript with zero runtime dependencies; Node.js `>=20`.
- Do not edit `AGENTS.md`, `package.json`, `.sowa/config.json`, `scripts/config.mjs`, `agents/`, `rules/workflow.md`, `index.js`, `skills/`, or `README.md`.
- Preserve existing config schema, `sandbox.env` reserved keys, portproxy helper protocol, plugin tools, and `slice exec`.
- All modified files are UTF-8 without BOM, LF, final newline.
- Spec/plan/stage documents remain untracked under `docs/`; task commits include only the files listed in each task.
- Code comments must not cite specs, plans, docs, ADRs, or checklists.
- Automated tests never invoke live WSL Podman/portproxy/host; live behavior remains expected `Not verified`.
- Never print or include `.env` values or secrets in error messages/details.

## Review Focus

1. `requiresDerivation` semantics: true for non-legacy published ports or literal `container_name` without legacy token ports; false for legacy tokenized compose (including literal `container_name`) so legacy records resume via original — covered in Task 1 and Task 5 tests.
2. Block-scalar scalar scanning: structural parsing skips bodies, but `#`-prefixed and normal body text is scanned for `SOWA_HOST_PORT`, `LOOPBACK_IP`, and `COMPOSE_PROJECT_NAME` interpolation (no YAML comment stripping inside block scalars) — covered in Task 1 tests.
3. Exclude ownership race and multi-entry block: slice record ownership checkpoint is persisted before exclude installation; multi-entry sorted block removes only the exact entry when no other slice/sandbox record references it; unrelated exclude content and line endings preserved — covered in Task 2 and Task 4/5 tests.
4. Derived path conflicts and safe write: original compose, `worktree.copy`, tracked-at-HEAD, existing file/dir/symlink in main or worktree all fail before mutation; exclusive `wx` write never unlinks an existing file on `EEXIST`/open failure; dirty-after-write fails `COMPOSE_DERIVED_NOT_IGNORED` — covered in Task 4 tests.
5. Rollback/close/resume edges: rollback regenerates a missing derived file before `down` (including `starting`), close(volumes) missing derived stays fail-closed, tracked-derived on branch/reconcile is rejected before merge, standard compose resume without derived record fails closed while legacy tokenized resume works — covered in Task 4 and Task 5 tests.

## Verification Plan

- **Pipeline audit:** `skipped (unchanged since 2f1a01376041f7a0535d1ade51a2dfbb8c3f6999)`. `AGENTS.md` has Task-level/Slice-level checks; `git diff 2f1a01376041f7a0535d1ade51a2dfbb8c3f6999..HEAD --stat -- AGENTS.md package.json .gitattributes` is empty and the checks section was not edited.
- **Slice base:** `8c9c2831a4e3f87768c362dfc81db5ed899ced7c` (current HEAD; parent of the Task 1 commit). Isolation is disabled (`worktree.enabled: false`, `sandbox.enabled: false`); work is committed directly on main by the orchestrator after each `task-verifier PASS`.
- **Task-level / Slice-level:** permanent commands from `AGENTS.md` `## Checks` — `npm run check`, `npm test`. Run both for each task and at slice verification; slice verification additionally runs `git diff --check 8c9c2831a4e3f87768c362dfc81db5ed899ced7c..HEAD` and the full pipeline.
- **Not applicable:** permanent opt-outs from `AGENTS.md`: install (`none — zero runtime dependencies`), single test (`none — use npm test`), lint/format (`none`), typecheck (`none`), build (`none`), integration/E2E (`none`), CI (`none`).
- **Slice exceptions:** none.
- **Expected Not verified:** live WSL Podman/portproxy/session-move behavior with the derived compose file, real `podman compose` parsing/startup, and live OpenCode V2 host slice tool invocation. Automated tests mock these boundaries; report as `Not verified`, never `PASS`.

---

### Task 1: Compose analyzer, transformer, and D1 `.env` policy

**Files:**
- Modify: `scripts/slice/compose.mjs`
- Test: `tests/slice/compose.test.mjs`

**Interfaces:**
- Consumes: existing `SliceError` and compose path/realpath/regular-file checks in `scripts/slice/compose.mjs`.
- Produces:
  - `deriveComposePath(composeFile) -> string`: normalize repo-relative path (`\` → `/`, collapse `.` segments); invalid NUL/absolute/drive/`..`/empty segments throw `COMPOSE_PATH_INVALID`; basename equal to `.sowa-compose.generated.yml` or path equal to derived path (case-insensitive on `win32`) throws `COMPOSE_DERIVED_PATH_CONFLICT`; returns canonical sibling POSIX path `<dir>/.sowa-compose.generated.yml`.
  - `validateCompose({ root, composeFile }) -> { logicalPorts, composeAbs, baseDir, derivedRel, derivedAbs, interpolatedVars, requiresDerivation }`: full fail-closed analysis; `interpolatedVars` includes `COMPOSE_PROJECT_NAME` when interpolated outside comments including block-scalar scalar content (not `$$`-escaped); `requiresDerivation` is true when any published TCP port entry is not an exact legacy token OR when a literal `container_name` exists with no exact legacy token port entries, else false.
  - `deriveCompose({ root, composeFile, projectName }) -> { logicalPorts, composeAbs, baseDir, derivedRel, derivedAbs, interpolatedVars, requiresDerivation, content }`: validates `projectName` against `/^[A-Za-z0-9][A-Za-z0-9_.-]*$/` (`COMPOSE_INVALID_ARGS`), transforms deterministically, validates derived `container_name` length `<= 255`.
  - `scanManagedDotEnv(baseDir, { interpolatedVars = [] } = {}) -> string[]`: always rejects `SOWA_HOST_PORT_*`; rejects `COMPOSE_PROJECT_NAME` only when in `interpolatedVars`; never rejects `LOOPBACK_IP`; preserves no-value-leak behavior and declaration-order return for other keys.
  - Derived output: `# Generated by SOWA; do not edit.\n` header; LF final newline; transformed port scalar `JSON.stringify("127.0.0.1:${SOWA_HOST_PORT_<logical>:?<message>}:<containerPort>")` with message preserved from legacy token or `SOWA host port <logical>` for plain ports; `container_name: JSON.stringify("<projectName>-<value>")`; non-transformed lines/comments preserved verbatim.
  - Error codes: existing `COMPOSE_UNSUPPORTED_KEY`, `COMPOSE_LOOPBACK_IP`, `COMPOSE_UDP_UNSUPPORTED`, `COMPOSE_INVALID_TOKEN`, `COMPOSE_PORT_RANGE`, `COMPOSE_DOTENV_MANAGED_KEY`, `COMPOSE_DOTENV_READ_FAILED`, `COMPOSE_PATH_INVALID`, `COMPOSE_INVALID_ARGS`; new `COMPOSE_UNSUPPORTED_SYNTAX`, `COMPOSE_UNSUPPORTED_PORT`, `COMPOSE_INVALID_CONTAINER_NAME`, `COMPOSE_DERIVED_PATH_CONFLICT`.

- [ ] **Step 1: Update/add failing tests in `tests/slice/compose.test.mjs`**

Cover the full matrix:
  - `deriveComposePath`: `docker-compose.yml` → `.sowa-compose.generated.yml`; `infra/compose.yml` → `infra/.sowa-compose.generated.yml`; `infra\compose.yml` and `./docker-compose.yml` normalized; rejects `../x`, `/abs`, `C:\x`, empty segment, NUL with `COMPOSE_PATH_INVALID`; rejects `.sowa-compose.generated.yml` basename/equal path with `COMPOSE_DERIVED_PATH_CONFLICT`.
  - Standard compose transform: plain short ports (`"8234:8080"`, `"127.0.0.1:8234:8080"`, `"0.0.0.0:8234:8080/tcp"`, quoted/unquoted), literal `container_name` scoped, other lines/comments preserved, deterministic header/format, duplicate logical ports deduped sorted.
  - Long syntax: keys in any order (`published` before `target`), quoted numerics (`target: "8080"`, `published: "8234"`), `host_ip` `0.0.0.0`/`127.0.0.1`, `protocol: tcp`, converted to one short line; rejects unknown/duplicate/missing keys, bare `-` nested mapping, uppercase/udp protocol, ephemeral `published` missing, ranges, IPv6, dynamic `$` interpolation.
  - Legacy tokens: exact token in published position accepted and message preserved; token with unsafe message chars (`"`, `\`, `{`, `$`, control) rejected `COMPOSE_INVALID_TOKEN`; malformed tokens rejected; exact token outside published position (e.g. `environment`, `command`, `labels`) rejected `COMPOSE_INVALID_TOKEN`; logical port out of range `COMPOSE_PORT_RANGE`.
  - Structural rejections: anchors/aliases/merge keys, flow-style `ports: [...]`/`{...}` (even with `udp`, `COMPOSE_UNSUPPORTED_SYNTAX` takes priority), tab indentation, `---`/`...`, missing/empty `services:`, duplicate service keys, duplicate `container_name` across services, interpolated/invalid/too-long derived `container_name` (call `deriveCompose` with long projectName/literal), `extends:`/`include:` existing codes, `LOOPBACK_IP` outside comments existing code.
  - Block scalars: `command: |` body with `# ${COMPOSE_PROJECT_NAME}` adds `COMPOSE_PROJECT_NAME` to `interpolatedVars`; body with `${SOWA_HOST_PORT_5432:?x}` → `COMPOSE_INVALID_TOKEN`; body with `LOOPBACK_IP` → `COMPOSE_LOOPBACK_IP`; `$$`-escaped sequences ignored.
  - `requiresDerivation`: plain port → true; literal `container_name` only → true; legacy token ports only → false; legacy token ports + literal `container_name` → false; no ports/no container_name → false.
  - `scanManagedDotEnv`: `SOWA_HOST_PORT_*` always rejected without leaking values; `LOOPBACK_IP` always allowed; `COMPOSE_PROJECT_NAME` rejected only when in `interpolatedVars`; declaration order/no-value-leak preserved.
  - Update existing tests whose old expectations conflict (flow-style UDP test now block-style long syntax for UDP; old `.env` tests for `LOOPBACK_IP`/`COMPOSE_PROJECT_NAME` updated per D1).

- [ ] **Step 2: Run `npm test`; verify the new/updated tests fail.**

- [ ] **Step 3: Implement `scripts/slice/compose.mjs`**

Implement the line/indent-aware parser and transformer per the spec: structural scan (services, ports list short/long items, `container_name`, block-scalar ranges, anchors/flow/tabs/multi-doc/duplicates, `extends`/`include`) plus scalar content scan for `LOOPBACK_IP`, `SOWA_HOST_PORT` tokens, and `$` interpolation; emit deterministic derived content; keep path safety checks and `scanManagedDotEnv` parsing with D1 policy. Export the four functions.

- [ ] **Step 4: Run `npm test` and `npm run check`; verify PASS.**

- [ ] **Step 5: Commit** — `git add scripts/slice/compose.mjs tests/slice/compose.test.mjs && git commit -m "feat(compose): derive per-slice compose from standard files"`.

### Task 2: Managed local exclude helpers and ref tracking check

**Files:**
- Modify: `scripts/slice/git.mjs`
- Test: `tests/slice/git.test.mjs`

**Interfaces:**
- Consumes: existing `runGit`, `spawnGit`, `assertRevision`, `normalizeRepoPath` helpers in `scripts/slice/git.mjs`.
- Produces:
  - `getInfoExcludePath(root) -> string`: absolute path from `git rev-parse --path-format=absolute --git-path info/exclude`; validates root; errors wrapped as `GIT_LOCAL_EXCLUDE_FAILED`.
  - `ensureLocalExclude(root, derivedRel) -> void`: validate canonical POSIX repo-relative path (reject NUL/CR/LF/absolute/`..`/backslash) else `GIT_LOCAL_EXCLUDE_FAILED`; create `info/` dir/file if missing; manage sorted unique escaped entries (`\`, `*`, `?`, `[`, `]`, leading `#`/`!`, trailing spaces escaped; leading `/` anchor) inside exact markers `# >>> sowa derived compose >>>` / `# <<< sowa derived compose <<<`; preserve unrelated content and its line endings; handle missing final newline/CRLF; atomic temp file in same directory + rename.
  - `removeLocalExclude(root, derivedRel) -> void`: remove only exact matching entry; remove marker block when empty; idempotent when file/entry/block missing; same validation/error code.
  - `isTrackedAtRef(root, ref, relPath) -> boolean`: validate ref with `assertRevision` semantics, run `git ls-tree -r -z --name-only <ref> -- <relPath>` with `GIT_LITERAL_PATHSPECS=1`; invalid ref/path errors as existing git errors.

- [ ] **Step 1: Add failing tests in `tests/slice/git.test.mjs`**

  - `getInfoExcludePath` resolves existing absolute path in main repo and linked worktree (shared common exclude).
  - `ensureLocalExclude` creates missing info dir/file, writes escaped anchored pattern, is idempotent, preserves unrelated lines/CRLF/no final newline; multiple derived paths coexist sorted; glob/comment characters escaped and `git status --porcelain --untracked-files=all` ignores matching derived file in worktree.
  - `removeLocalExclude` removes only matching entry, keeps other entries, removes markers when empty, idempotent on missing file/entry; rejects NUL/CR/LF/absolute/`..`/backslash with `GIT_LOCAL_EXCLUDE_FAILED`.
  - `isTrackedAtRef` detects tracked path on branch commit and not untracked/other branch; literal pathspec treats `[`, `*` literally; invalid ref rejected.

- [ ] **Step 2: Run `npm test`; verify the new tests fail.**

- [ ] **Step 3: Implement the four exports in `scripts/slice/git.mjs`.**

- [ ] **Step 4: Run `npm test` and `npm run check`; verify PASS.**

- [ ] **Step 5: Commit** — `git add scripts/slice/git.mjs tests/slice/git.test.mjs && git commit -m "feat(git): manage local exclude entries for derived compose"`.

### Task 3: Sandbox record field and compose command resolution

**Files:**
- Modify: `scripts/slice/sandbox.mjs`
- Test: `tests/slice/sandbox.test.mjs`

**Interfaces:**
- Consumes: existing `allocateSandbox`, `buildComposeCommand`, `executeCompose`, `startSandbox`, `stopSandbox`, `waitForHealth` in `scripts/slice/sandbox.mjs`.
- Produces:
  - `allocateSandbox({ ..., derivedComposeFile })`: optional repo-relative POSIX path validation (reject non-string/empty/NUL/absolute/win-absolute/backslash/`..` segments) with `SANDBOX_INVALID_ARGS`; record includes `derivedComposeFile` only when provided (existing records without it unchanged).
  - `buildComposeCommand({ sandboxRecord, config, worktreePath, projectName, portMap, composeArgs })`: resolve `-f` as validated `sandboxRecord.derivedComposeFile` when present → else validated `sandboxRecord.composeFile` when present → else `config.sandbox.composeFile`; invalid record path throws `SANDBOX_INVALID_RECORD`; do not call `readComposeFile(sandbox)` when a valid record path is used; `-p` and managed env unchanged. Direct calls without `sandboxRecord` keep using config compose file.
  - `executeCompose` passes `sandboxRecord` into `buildComposeCommand`; `startSandbox`/`stopSandbox`/`waitForHealth` pass the record unchanged.

- [ ] **Step 1: Add failing tests in `tests/slice/sandbox.test.mjs`**

  - `allocateSandbox` stores `derivedComposeFile` when provided, omits it when absent, rejects invalid paths with `SANDBOX_INVALID_ARGS`.
  - `buildComposeCommand` uses `sandboxRecord.derivedComposeFile` for `-f` while keeping `-p`/managed env; falls back to `sandboxRecord.composeFile` then config; rejects invalid record paths with `SANDBOX_INVALID_RECORD`.
  - `startSandbox`/`waitForHealth`/`stopSandbox` compose invocations pass `-f <derivedRel>` when record has `derivedComposeFile`; existing tests without it stay passing (update only conflicting argv expectations).

- [ ] **Step 2: Run `npm test`; verify the new tests fail.**

- [ ] **Step 3: Implement record field validation and command resolution in `scripts/slice/sandbox.mjs`.**

- [ ] **Step 4: Run `npm test` and `npm run check`; verify PASS.**

- [ ] **Step 5: Commit** — `git add scripts/slice/sandbox.mjs tests/slice/sandbox.test.mjs && git commit -m "feat(sandbox): run compose from derived compose record path"`.

### Task 4: Lifecycle preflight, start, and rollback integration

**Files:**
- Modify: `scripts/slice/lifecycle.mjs`
- Test: `tests/slice/lifecycle-start.test.mjs`

**Interfaces:**
- Consumes: Task 1 `deriveCompose`/`validateCompose`/`deriveComposePath`/`scanManagedDotEnv`; Task 2 exclude/tracking helpers; Task 3 `derivedComposeFile` record/command support.
- Produces:
  - `buildContext`: expose `ctx.compose.deriveComposePath`, `ctx.compose.deriveCompose`, `ctx.git.getInfoExcludePath`, `ctx.git.ensureLocalExclude`, `ctx.git.removeLocalExclude`, `ctx.git.isTrackedAtRef` via `pickModuleFn`.
  - `preflightStart` order: normalize spec/plan docs and compute/validate `sliceId` before `validateSandboxPreflight(ctx, { mainRoot, config, sliceId })`.
  - `validateSandboxPreflight`: run `deriveCompose` in `mainRoot` with `composeProjectName(sliceId, mainRoot)`; validate result fields (`logicalPorts`, `composeAbs`, `baseDir`, `derivedRel`, `derivedAbs`, `interpolatedVars`, `requiresDerivation`, `content`) else `COMPOSE_INVALID_RESULT`; reject `COMPOSE_DERIVED_PATH_CONFLICT` when normalized `derivedRel` equals `composeRel`, matches normalized `config.worktree.copy` entry (case-insensitive on `win32`), is tracked at HEAD, or any lstat entry exists at mainRoot/derivedRel; call `scanManagedDotEnv(compose.baseDir, { interpolatedVars: compose.interpolatedVars })`; return `logicalPorts`, `composeRel`, `composeAbs`, `baseDir`, `derivedRel`.
  - `withLocalExcludeLock(ctx, paths, fn)`: `ctx.state.withLock(path.join(paths.locksDir, 'local-exclude.lock'), fn, ctx.lockOptions ?? {})`.
  - `cleanupDerivedComposeExclude(ctx, { mainRoot, paths, sliceId, record, sandboxRecord, worktreePath })`: resolve derivedRel from slice record → sandbox record → tolerant `deriveComposePath(record.config.sandbox.composeFile)` (skip if all absent/invalid or sandbox disabled without derived fields); remove derived file if present (tolerate ENOENT); under exclude lock remove entry only if no other slice/sandbox record references the same normalized derivedRel; use `mainRoot`; errors propagate.
  - Start in `executeStart` inside the sandbox branch after docs commit: derive from worktree original compose; persist `derivedComposeFile` on slice record + `derivedComposePrepared: true` checkpoint before exclude; under exclude lock call `ensureLocalExclude(worktreePath, derivedRel)`; verify derivedAbs absent (lstat else `COMPOSE_DERIVED_PATH_CONFLICT`); write UTF-8 with exclusive `wx` (unlink only after successful open and later write/close failure; wrap `COMPOSE_DERIVED_WRITE_FAILED`); check `getDirty(worktreePath)` contains no derived path (`COMPOSE_DERIVED_NOT_IGNORED`); checkpoint `derivedComposeWritten: true`; pass `derivedComposeFile` to `allocateSandbox`.
  - Rollback in `rollbackStartTransaction`: before `stopSandbox` when sandbox record exists and `stackStatus !== 'destroyed'`, if `sandboxRecord.derivedComposeFile` is present and the derived file is missing in the worktree, regenerate deterministically from worktree original compose with `projectName = sandboxRecord.projectName` (fallback `composeProjectName(sliceId, mainRoot)`), re-ensure exclude under lock, write exclusive file (skip if exists); regeneration failure throws actionable `COMPOSE_DERIVED_REGENERATION_FAILED` leaving `rolling_back`; `destroyed` still skips `down`; after worktree removal call `cleanupDerivedComposeExclude` with `mainRoot` before slice state deletion; sandbox-disabled rollback unchanged.

- [ ] **Step 1: Update/add failing tests in `tests/slice/lifecycle-start.test.mjs`**

  - Update existing start tests/mocks for new DI helpers, derived `-f .sowa-compose.generated.yml` argv, slice record `derivedComposeFile`, checkpoints, and exclude/worktree cleanliness; keep legacy tokenized compose start working.
  - End-to-end standard compose (plain short ports + `container_name`): start writes sibling derived file with scoped name and tokens, original compose bytes unchanged in main and worktree, worktree `git status` clean, sandbox `up` argv uses derived path with allocated env, sandbox record has `derivedComposeFile`, slice record ownership checkpoint set before exclude.
  - Preflight conflicts: derived path tracked at HEAD, existing ignored/untracked file/dir/symlink in main, `worktree.copy` entry (normalized/case), too-long derived `container_name` fails before worktree/stack mutation.
  - `.env` D1: `SOWA_HOST_PORT_*` always fails; `LOOPBACK_IP` allowed; `COMPOSE_PROJECT_NAME` fails only when interpolated (including block scalar) and allowed otherwise.
  - Rollback: failure after derived write removes exclude entry when unused and keeps it when another slice record references same derivedRel; rollback with sandbox record `starting` and missing derived file regenerates before `down`; regeneration failure leaves `rolling_back`; sandbox-disabled rollback unaffected.
  - Derived write failure (`EEXIST`/open failure) never unlinks existing user file; dirty-after-write path raises `COMPOSE_DERIVED_NOT_IGNORED`.

- [ ] **Step 2: Run `npm test`; verify the new/updated tests fail.**

- [ ] **Step 3: Implement lifecycle changes in `scripts/slice/lifecycle.mjs` per Interfaces.**

- [ ] **Step 4: Run `npm test` and `npm run check`; verify PASS.**

- [ ] **Step 5: Commit** — `git add scripts/slice/lifecycle.mjs tests/slice/lifecycle-start.test.mjs && git commit -m "feat(slice): generate and clean derived compose during start and rollback"`.

### Task 5: Close(volumes), tracked-derived merge guard, and resume fail-closed

**Files:**
- Modify: `scripts/slice/lifecycle.mjs`
- Test: `tests/slice/lifecycle-close.test.mjs`, `tests/slice/lifecycle-ops.test.mjs`

**Interfaces:**
- Consumes: Task 4 helpers/DI, Task 1/2/3 exports.
- Produces:
  - `validateResumeSandboxPreflight`: validate new compose result fields (`derivedRel`, `interpolatedVars`, `requiresDerivation`) with `COMPOSE_INVALID_RESULT`; pass `interpolatedVars` to `scanManagedDotEnv`; return `logicalPorts`, `composeAbs`, `baseDir`, `derivedRel`, `interpolatedVars`, `requiresDerivation`.
  - `ensureResumeStackLocked`: after `validateResumeSandboxPreflight` and destroyed-record cleanup, if `resumeCompose.requiresDerivation === true` and the record that would be used has no non-empty `derivedComposeFile` (existing record or fresh allocation), throw `COMPOSE_DERIVED_RECORD_MISSING` before allocation/start; legacy tokenized compose (`requiresDerivation: false`) keeps existing behavior; no new resume regeneration.
  - `prepareActiveCloseLocked` and `reconcileActiveCompletedMergeLocked`: when `record.sandboxEnabled === true`, resolve derivedRel from record/config (tolerant), and if `ctx.git.isTrackedAtRef(mainRoot, record.branch, derivedRel)` is true throw `COMPOSE_DERIVED_PATH_CONFLICT` before merge/closing transition.
  - `finalizeCloseRemovalLocked`: call `cleanupDerivedComposeExclude` with `mainRoot` on every pass (even when `worktreeRemoved: true`) before deleting slice state; close(volumes) missing derived during health/stop remains fail-closed (`SANDBOX_UNHEALTHY`/`SANDBOX_STOP_FAILED`).

- [ ] **Step 1: Add/update failing tests**

  - `tests/slice/lifecycle-close.test.mjs`: close(volumes) for a standard-compose slice stops stack with `-f .sowa-compose.generated.yml`, removes worktree/derived file and exclude entry when unused; keeps exclude entry when another slice record references same derivedRel; missing derived file at close fails closed (`SANDBOX_UNHEALTHY` or `SANDBOX_STOP_FAILED`); force-added derived file on slice branch rejected with `COMPOSE_DERIVED_PATH_CONFLICT` before merge; completed-merge reconcile also rejects tracked derived file; cleanup runs when `worktreeRemoved` checkpoint already true.
  - `tests/slice/lifecycle-ops.test.mjs`: resume standard compose with sandbox record missing `derivedComposeFile` fails `COMPOSE_DERIVED_RECORD_MISSING` before start; resume with destroyed/absent sandbox record for standard compose fails closed; legacy tokenized compose without `derivedComposeFile` resumes via original (including literal `container_name`); container-name-only standard compose without derived record fails closed; resume preflight passes `interpolatedVars` for `.env` `COMPOSE_PROJECT_NAME` (interpolated fails, non-interpolated allowed, `LOOPBACK_IP` allowed, `SOWA_HOST_PORT_*` always fails).
  - Update existing close/resume test expectations affected by new record/checkpoint fields or DI helpers.

- [ ] **Step 2: Run `npm test`; verify the new/updated tests fail.**

- [ ] **Step 3: Implement the close/reconcile/resume changes in `scripts/slice/lifecycle.mjs` per Interfaces.**

- [ ] **Step 4: Run `npm test` and `npm run check`; verify PASS.**

- [ ] **Step 5: Commit** — `git add scripts/slice/lifecycle.mjs tests/slice/lifecycle-close.test.mjs tests/slice/lifecycle-ops.test.mjs && git commit -m "feat(slice): guard merge and resume for derived compose"`.
