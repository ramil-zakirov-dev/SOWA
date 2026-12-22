# Derived Compose S1: On-the-Fly Compose Generation Design

## Context and Intent

Stage framing: `docs/superpowers/stages/2026-12-21-derived-compose-framing.md`
(locked; D1=A, D2=A, D3=A).

SOWA sandbox slices currently require the consumer to rewrite
`docker-compose.yml` with exact `${SOWA_HOST_PORT_<port>:?<message>}` tokens
and to keep `.env` free of reserved keys. S1 removes that requirement for the
start-to-close path: SOWA analyzes the original standard compose, generates a
deterministic sibling derived compose inside the slice worktree (published TCP
host ports remapped to SOWA env tokens and `container_name` scoped to the slice
compose project), excludes the derived file locally from git, and runs the
sandbox stack with the derived file. The original compose stays untouched and
usable with plain `docker compose up`.

S1 is the walking skeleton for the stage: fail-closed transformer, `.env`
policy, derived path/exclude, start preflight/execute/rollback, and
close(volumes) consumption. S2 extends the contract across the remaining
lifecycle/recovery matrix; S3 updates skill/docs/contracts.

## Goals

- Replace the token-required compose contract with a zero-runtime-dependency
  fail-closed analyzer/transformer in `scripts/slice/compose.mjs`:
  - accept standard block-style compose files with short and long TCP port
    syntax and literal `container_name`;
  - accept exact legacy `${SOWA_HOST_PORT_<port>:?<message>}` tokens in
    published host-port position (D2=A) and normalize them;
  - return logical ports = original published TCP host ports;
  - produce deterministic derived content using exact
    `${SOWA_HOST_PORT_<port>:?<message>}` tokens and a project-scoped literal
    `container_name`;
  - reject unsupported constructs with actionable, non-secret-leaking errors.
- Implement D1=A `.env` policy: always reject `SOWA_HOST_PORT_*` in compose-dir
  `.env`; reject `COMPOSE_PROJECT_NAME` only when the original compose actually
  interpolates it; allow `LOOPBACK_IP` in `.env` always (the original compose
  cannot interpolate it because `COMPOSE_LOOPBACK_IP` rejects it).
- Compute a deterministic sibling derived path from `sandbox.compose_file`,
  persist ownership of the derived path in the slice record before installing
  the managed multi-entry local exclude block in the shared
  `<git-common-dir>/info/exclude`, and keep the worktree `git status` clean.
- Generate and checkpoint the derived file during slice start before stack
  start, record it in the sandbox record, and use it for every compose command
  (`up`, `ps`, `down`, `down -v`) in S1 start/health/rollback/close(volumes).
- Clean up the derived file and managed exclude entry idempotently on rollback
  and close(volumes) while preserving other slices' exclude needs.
- Fail closed in S1 when resume would need to run a standard compose without a
  derived compose record; legacy tokenized compose keeps working via the
  original file.
- Keep `sandbox.env`, portproxy, `slice exec`, config schema, plugin tools, and
  legacy tokenized compose behavior working.

## Non-Goals

- S2 lifecycle matrix: resume port reallocation, abort, teardown, discard,
  closed-pending-teardown, crash recovery beyond the minimal fail-closed
  compatibility behavior specified here.
- S3 skill/references/README/contract-guard updates.
- General YAML 1.2 parsing; anchors/aliases/merge keys; flow-style;
  `extends`/`include`; multiple or override compose files; UDP, SCTP, port
  ranges, IPv6 host binding; Docker/non-WSL runtimes; rewriting fixed
  network/volume names beyond `container_name`.
- Modifying the consumer's original compose file on disk.
- Changing `.sowa/config.json` schema, `sandbox.env` reserved keys, portproxy
  helper protocol, or plugin tools.

## Constraints and Verified Facts

- SOWA is pure ESM JavaScript with zero runtime dependencies; Node.js `>=20`;
  tests use `node:test`; permanent checks are `npm run check` and `npm test`
  (`AGENTS.md`).
- Verified in the installed `podman-compose 1.0.6` source (from the isolation
  design): it changes directory to the compose file's directory, loads `.env`
  from that directory and applies those values over the process environment,
  and uses `-p` ahead of top-level `name:` when supplied.
- Git 2.47.1: a linked worktree reads the shared
  `<git-common-dir>/info/exclude`; `git rev-parse --path-format=absolute
  --git-path info/exclude` resolves it, and writing an entry there keeps
  `git status --porcelain=v1 -z --untracked-files=all` clean in the worktree.
- Current compose seam: `scripts/slice/compose.mjs` (`validateCompose`,
  `scanManagedDotEnv`); lifecycle preflight/resume call them in
  `scripts/slice/lifecycle.mjs:1047-1174`; sandbox commands call
  `buildComposeCommand` in `scripts/slice/sandbox.mjs:318-349`; sandbox record
  stores `composeFile`, `ip`, `portMap`, `projectName`, `stackStatus`
  (`scripts/slice/sandbox.mjs:484-559`); clean-worktree gates run in
  `scripts/slice/lifecycle.mjs:2217-2246` and rollback
  `scripts/slice/lifecycle.mjs:821-997`.
- `composeProjectName(sliceId, mainRoot)` returns
  `sowa-<slice>-<repoHash>` (matches the sandbox project-name pattern
  `/^[A-Za-z0-9][A-Za-z0-9_.-]*$/`); logical port keys are numeric
  `1..65535`; `buildManagedComposeEnv` sets `COMPOSE_PROJECT_NAME` and
  `SOWA_HOST_PORT_<logicalPort>` from the sandbox record's `portMap`.
- `getDirty` parses `git status --porcelain=v1 -z --untracked-files=all`;
  ignored files do not appear.
- `ctx.state.withLock(lockPath, fn, options)` and `paths.locksDir` provide the
  repo-local lock primitive; `paths.locksDir` lives under the git common dir.
- `docs/` stays untracked; task commits include only the files listed in each
  task.

## Approaches Considered

- **Fail-closed line/indent transformer (chosen in stage framing):** zero
  runtime dependencies, deterministic output, no WSL dependency during
  preflight; restricted compose subset with explicit errors. Rejected: adding a
  YAML dependency (violates zero-runtime-dependency contract), `podman compose
  config` normalization (provider variability and secret interpolation into
  generated files), committed overlay file (still a repo file and compose port
  merge semantics).
- **Generated sibling file + managed shared info/exclude (chosen D3=A):**
  preserves compose base directory for relative paths/`.env`/`env_file`, no
  non-standard podman flags. Rejected: per-worktree `core.excludesFile`
  (changes local git config and overrides global excludes), separate runtime
  directory (breaks base-dir semantics).
- **Legacy token acceptance (chosen D2=A):** preserves already migrated
  projects and active records; malformed or out-of-position token-like forms
  fail closed.
- **Derived file uses SOWA env tokens, container name baked literal:** port
  reallocation on resume changes only env values, never derived content;
  baking the literal slice project name into `container_name` avoids `.env`
  overriding `COMPOSE_PROJECT_NAME` in derived output.
- **Ownership recorded in slice record before exclude install:** closes the
  race where another slice's cleanup removes the shared exclude entry between
  start's exclude write and sandbox record creation.
- **Fail-closed resume without derived record (owner decision):** standard
  compose resume without `derivedComposeFile` fails with
  `COMPOSE_DERIVED_RECORD_MISSING`; full resume regeneration is S2.

## Design

### 1. Compose analyzer/transformer (`scripts/slice/compose.mjs`)

Export:

- `deriveComposePath(composeFile) -> string`: normalize the repo-relative path
  (`\` → `/`, collapse `.` segments). Invalid paths (NUL, absolute paths, drive
  letters, `..`, empty segments) throw `COMPOSE_PATH_INVALID`. A path whose
  basename equals the derived basename (`.sowa-compose.generated.yml`) or that
  equals the derived path (case-insensitive on `win32`) throws
  `COMPOSE_DERIVED_PATH_CONFLICT`. Return the canonical repo-relative POSIX
  sibling path in the same directory with fixed basename
  `.sowa-compose.generated.yml` (for example `docker-compose.yml` →
  `.sowa-compose.generated.yml`; `infra/compose.yml` →
  `infra/.sowa-compose.generated.yml`).
- `validateCompose({ root, composeFile })`: keep the existing path/realpath/
  regular-file/UTF-8-BOM checks and return
  `{ logicalPorts, composeAbs, baseDir, derivedRel, derivedAbs,
  interpolatedVars, requiresDerivation }`. It performs the full fail-closed
  analysis below but does not need `projectName` (container-name literal
  validation only). `interpolatedVars` contains `COMPOSE_PROJECT_NAME` when the
  original compose interpolates it outside comments, including inside
  block-scalar scalar content (not `$$`-escaped).
  `requiresDerivation` is true when at least one published TCP port entry is
  not an exact legacy SOWA token (a plain port needs tokenization), or when a
  literal `container_name` is present with no exact legacy token port entries
  (a standard compose with only `container_name` still needs derived name
  scoping). A legacy tokenized compose with literal `container_name` has
  `requiresDerivation: false`, so legacy records without a derived compose file
  can resume via the original file; a standard compose with only
  `container_name` fails closed on resume without a derived record.
- `deriveCompose({ root, composeFile, projectName })`: validate `projectName`
  against `/^[A-Za-z0-9][A-Za-z0-9_.-]*$/` (else `COMPOSE_INVALID_ARGS`), run
  the analysis, transform, validate derived `container_name` length `<= 255`,
  and return
  `{ logicalPorts, composeAbs, baseDir, derivedRel, derivedAbs,
  interpolatedVars, requiresDerivation, content }`. Pure (writes nothing).
- `scanManagedDotEnv(baseDir, { interpolatedVars = [] } = {})`: keep the
  existing `.env` parsing and no-value-leak error behavior; D1 policy:
  - always report `SOWA_HOST_PORT_*` keys as `COMPOSE_DOTENV_MANAGED_KEY`;
  - report `COMPOSE_PROJECT_NAME` only when it is in `interpolatedVars`;
  - never report `LOOPBACK_IP` from `.env` (allowed always);
  - all other keys returned in declaration order as before.

Supported original compose subset (block style only):

- Require a top-level `services:` mapping with at least one service; service
  names are plain keys; other top-level keys (`version`, `name`, `volumes`,
  `networks`, etc.) are preserved verbatim. Duplicate service keys are
  rejected.
- Service `container_name:` with a single literal scalar (plain, single- or
  double-quoted) matching `^[A-Za-z0-9][A-Za-z0-9_.-]*$`; no `$` interpolation.
  Duplicate `container_name` keys in one service or duplicate literal values
  across services are rejected. Derived output:
  `container_name: "<projectName>-<value>"` (double-quoted, same indentation);
  derived length must be `<= 255` characters.
- Service `ports:` list items:
  - short syntax scalar (quoted or plain): optional `host_ip:` prefix
    (`127.0.0.1` or `0.0.0.0` accepted and normalized to `127.0.0.1`; any other
    IP or IPv6 rejected), published host port (integer `1..65535` or exact
    legacy token), container port (integer `1..65535`), optional `/tcp`
    protocol (default TCP). Numeric fields accept plain or quoted decimal
    digits `^[1-9][0-9]{0,4}$` (no leading zeros). Ephemeral/container-only
    mappings, ranges, dynamic `$` interpolation, non-lowercase/unsupported
    protocols, and missing container ports are rejected. Derived output line
    (same indentation, double-quoted via `JSON.stringify`):
    `"127.0.0.1:${SOWA_HOST_PORT_<logical>:?<message>}:<containerPort>"`
    where `<message>` is the legacy token message when a legacy token was used
    and `SOWA host port <logical>` for plain ports; explicit `/tcp` is dropped.
  - long syntax mapping item starting with `- <key>: <value>` where the first
    key may be any of `target`, `published`, `host_ip`, or `protocol`
    (continuation keys at the item's mapping indentation, any order; bare `-`
    with nested mapping is rejected as unsupported syntax). Required `target`
    and `published` (integer or exact legacy token), optional `host_ip`
    (`127.0.0.1`/`0.0.0.0`), optional `protocol` (`tcp` only), and no unknown
    or duplicate keys. Numeric fields accept plain or quoted decimal digits
    `^[1-9][0-9]{0,4}$` in both short and long syntax. Derived output is one
    short-syntax line using the same token format; continuation lines are
    removed.
  - exact legacy token regex
    `^\$\{SOWA_HOST_PORT_([1-9][0-9]{0,4}):\?([^"{}$\\\x00-\x1f\r\n}]*)\}$`
    (safe message charset, no `"`/`\`/`{`/`}`/`$`/control chars); logical port
    `1..65535` (`COMPOSE_PORT_RANGE` otherwise); any malformed, out-of-position,
    or non-exact `SOWA_HOST_PORT` reference anywhere in the original compose
    outside comments (including block-scalar scalar content) fails with
    `COMPOSE_INVALID_TOKEN`. Exact tokens are accepted only in published
    host-port position.
- Logical ports are the sorted unique published TCP host ports from all
  transformed entries.
- Parser structure: structural validation runs before port grammar (flow-style
  long syntax is rejected as `COMPOSE_UNSUPPORTED_SYNTAX` even if it mentions
  `udp`). Block-scalar bodies (`|`, `>`, `|-`, `>-`, etc.) are skipped for
  structural parsing (keys, ports, `container_name`, anchors), but their scalar
  content is still scanned as interpolated scalar text. Inside block-scalar
  bodies YAML comments are not stripped: the entire body text is scanned,
  including lines starting with `#`, because podman-compose interpolates scalar
  content. `SOWA_HOST_PORT` references inside block scalars fail with
  `COMPOSE_INVALID_TOKEN`, `LOOPBACK_IP` references fail with
  `COMPOSE_LOOPBACK_IP`, and `COMPOSE_PROJECT_NAME` interpolation inside block
  scalars is included in `interpolatedVars`. Outside block scalars ignore
  comments; scan `$` sequences by consuming `$$` pairs as literal `$` and
  treating remaining `$VAR`/`${VAR...}` as interpolation.
- Line handling: strip UTF-8 BOM; accept LF/CRLF/CR input; emit LF with a final
  newline; prepend `# Generated by SOWA; do not edit.\n`; preserve all
  non-transformed lines and comments verbatim; transformed lines drop their
  original inline comment; emit derived scalars via `JSON.stringify` for
  double-quoted YAML safety.
- Fail-closed rejections (with file/line/reason, no values from `.env` or
  environment):
  - `COMPOSE_UNSUPPORTED_KEY`: `extends:` or `include:` (existing code).
  - `COMPOSE_LOOPBACK_IP`: `LOOPBACK_IP` outside comments (including
    block-scalar scalar content) in the original compose (existing code; keeps
    original compose unable to interpolate it).
  - `COMPOSE_UDP_UNSUPPORTED`: UDP port entries in supported port syntax
    (existing code).
  - `COMPOSE_INVALID_TOKEN` / `COMPOSE_PORT_RANGE`: malformed/out-of-position/
    out-of-range legacy tokens (existing codes).
  - `COMPOSE_UNSUPPORTED_SYNTAX`: anchors/aliases/merge keys in structural
    positions, flow-style mappings/sequences for services/ports/container_name,
    tab indentation, multi-document markers (`---`/`...`), bare `-` port item,
    missing/empty `services:`, duplicate service/long-item keys, unsupported
    service key forms, or unparseable structure.
  - `COMPOSE_UNSUPPORTED_PORT`: ephemeral/container-only ports, port ranges,
    unsupported host IPs/IPv6, dynamic `$` interpolation in port values,
    non-TCP/uppercase protocols, invalid numbers, long-syntax missing/unknown
    keys.
  - `COMPOSE_INVALID_CONTAINER_NAME`: interpolated, empty, invalid, duplicate
    across services, or too-long derived `container_name`.
  - `COMPOSE_DERIVED_PATH_CONFLICT`: `composeFile` equals derived path or
    derived path conflicts with existing/tracked/copied user file (see §2).

### 2. Derived file and local exclude (`scripts/slice/git.mjs`, `lifecycle.mjs`)

- `git.mjs` new exports:
  - `getInfoExcludePath(root) -> string`: run
    `git rev-parse --path-format=absolute --git-path info/exclude` from `root`,
    validate/return the absolute path.
  - `ensureLocalExclude(root, derivedRel) -> void` and
    `removeLocalExclude(root, derivedRel) -> void`: manage a multi-entry
    managed block in the info/exclude file:
    ```
    # >>> sowa derived compose >>>
    /<escaped derivedRel 1>
    /<escaped derivedRel 2>
    # <<< sowa derived compose <<<
    ```
    Entries are normalized canonical POSIX derived paths, escaped for gitignore
    glob/comment characters (`\`, `*`, `?`, `[`, `]`, leading `#`/`!`, trailing
    spaces), deduplicated and sorted. `ensure` adds one entry idempotently;
    `remove` removes only the exact matching entry and removes the marker block
    when no entries remain. Preserve unrelated content and its line endings
    verbatim; write the managed block with LF; create missing `info/` directory
    and file; handle missing final newline and CRLF; write atomically via a
    temp file in the same directory + rename; reject derivedRel containing
    CR/LF/NUL. Wrap git/IO failures in `GIT_LOCAL_EXCLUDE_FAILED` (lock timeout
    keeps `LOCK_TIMEOUT`).
  - `isTrackedAtRef(root, ref, relPath) -> boolean`: validate `ref` with the
    existing revision validation, then run `git ls-tree -r -z --name-only
    <ref> -- <relPath>` with `GIT_LITERAL_PATHSPECS=1` (matching
    `isTrackedAtHead`); used to detect force-added derived files on the slice
    branch before merge and during completed-merge reconciliation.
- Lifecycle wraps exclude mutations in a repo-global lock via
  `ctx.state.withLock(path.join(paths.locksDir, 'local-exclude.lock'), fn,
  ctx.lockOptions)` (new `withLocalExcludeLock` helper in lifecycle).
- Preflight (`validateSandboxPreflight`):
  - compute/validate `sliceId` (and normalize spec/plan docs) before sandbox
    preflight in `preflightStart`, then pass `sliceId`/computed `projectName =
    composeProjectName(sliceId, mainRoot)` and run `deriveCompose` on the
    original compose in `mainRoot`, so container-name length and all transform
    errors fail before worktree/stack mutation; note that docs path/slice id
    errors now surface before compose preflight errors; require original
    compose tracked at HEAD (`COMPOSE_NOT_TRACKED` unchanged);
  - reject with `COMPOSE_DERIVED_PATH_CONFLICT` when `derivedRel` (normalized,
    case-insensitive on `win32`) equals `composeRel`, matches a normalized
    `config.worktree.copy` path (same normalization as `copyWorktreeFiles`,
    case-insensitive on `win32`), is tracked at HEAD, or any filesystem entry
    exists at the derived path in `mainRoot` (lstat: file/dir/symlink,
    including ignored/untracked files);
  - call `scanManagedDotEnv(compose.baseDir, { interpolatedVars:
    compose.interpolatedVars })` with D1 policy;
  - validate result shape including `derivedRel`, `interpolatedVars`,
    `requiresDerivation` (else `COMPOSE_INVALID_RESULT`);
  - return `logicalPorts`, original `composeRel`/`composeAbs`/`baseDir`, and
    `derivedRel`.
- Start (`executeStart`, after docs commit and before sandbox allocation/start):
  - derive content from the worktree original compose with
    `projectName = composeProjectName(sliceId, mainRoot)`;
  - under the slice lock, persist `derivedComposeFile: derivedRel` in the slice
    record and start checkpoint (`derivedComposePrepared: true`) before
    installing exclude; this ownership record closes the cleanup race with
    other slices;
  - under `withLocalExcludeLock`, call `ensureLocalExclude(worktreePath,
    derivedRel)` before writing;
  - verify no filesystem entry exists at `derivedAbs` in the worktree (lstat;
    else `COMPOSE_DERIVED_PATH_CONFLICT`), then write UTF-8 directly with
    exclusive create (`flag: 'wx'`), no temp file in the worktree; unlink the
    partial file only when exclusive open already succeeded and a later
    write/close step failed (never unlink on `EEXIST`/open failure), and throw
    `COMPOSE_DERIVED_WRITE_FAILED`;
  - verify worktree cleanliness after write: if `getDirty(worktreePath)`
    contains the derived path, throw `COMPOSE_DERIVED_NOT_IGNORED`;
  - checkpoint `derivedComposeWritten: true`;
  - pass `derivedComposeFile: derivedRel` into `allocateSandbox`; sandbox
    record stores `derivedComposeFile` alongside original `composeFile`.
- Sandbox record/command (`scripts/slice/sandbox.mjs`):
  - `allocateSandbox` accepts optional `derivedComposeFile`: repo-relative POSIX
    path with no absolute/`..`/backslash/NUL, else `SANDBOX_INVALID_ARGS`;
    stores it when present.
  - `buildComposeCommand` resolves `-f`: validate/use
    `sandboxRecord.derivedComposeFile` when present (invalid →
    `SANDBOX_INVALID_RECORD`); else validate/use `sandboxRecord.composeFile`
    when present (invalid → `SANDBOX_INVALID_RECORD`); else
    `config.sandbox.composeFile`. Do not call `readComposeFile(sandbox)` when a
    valid record path is used. `executeCompose`, `waitForHealth`, `startSandbox`,
    `stopSandbox` pass the record; `-p` and managed env remain unchanged.
- Cleanup helper (used by rollback and close(volumes), reusable by S2):
  - resolve `derivedRel` from the slice record's `derivedComposeFile` when
    present, else the sandbox record's `derivedComposeFile` when present, else
    try `deriveComposePath(current.config.sandbox.composeFile)`; if all are
    absent or invalid, skip exclude cleanup tolerantly instead of blocking
    rollback/close; skip cleanup when `sandboxEnabled !== true` and no derived
    field exists;
  - remove the derived file when it exists (after stack stop; worktree removal
    also removes it), tolerating a missing file;
  - under `withLocalExcludeLock`, call `removeLocalExclude(mainRoot,
    derivedRel)` only when no other slice record or sandbox record (excluding
    the current slice) references the same normalized `derivedComposeFile`;
    otherwise keep the entry. Use `mainRoot` for exclude access even after the
    worktree is removed;
  - cleanup failures propagate (fail closed; state remains
    `rolling_back`/`closing_*` for recovery retry); cleanup is idempotent.
- Rollback (`rollbackStartTransaction`):
  - if a sandbox record exists and `stackStatus !== 'destroyed'`, ensure the
    derived file exists before `stopSandbox`: when
    `sandboxRecord.derivedComposeFile` is present and the file is missing in the
    worktree, regenerate it deterministically from the worktree original
    compose with `projectName = sandboxRecord.projectName` (re-ensuring the
    exclude entry under the lock) before calling `stopSandbox`. This applies to
    `starting` as well as `running`/`stopped` statuses; `destroyed` still skips
    `down`. If regeneration fails (original compose missing/invalid), report an
    actionable error and keep `rolling_back` for recovery;
  - after stop, existing release/delete sandbox state, remove worktree, restore
    docs, delete slice state order stays; run exclude cleanup (with
    `mainRoot`) after worktree removal and before slice state deletion.
- Close(volumes) (`advanceCleanupLocked` + `finalizeCloseRemovalLocked`):
  existing stop/portproxy/allocation/delete-sandbox order stays; `stopSandbox`
  uses the derived file before worktree removal; in
  `finalizeCloseRemovalLocked`, run exclude cleanup on every pass even when
  `worktreeRemoved: true` (before deleting slice state), using the slice record
  `derivedComposeFile`/config fallback and `mainRoot`. Before merge in
  `prepareActiveCloseLocked` and during
  `reconcileActiveCompletedMergeLocked`, when `sandboxEnabled === true`, check
  `isTrackedAtRef(mainRoot, record.branch, derivedRel)` (derivedRel from record
  or config) and reject a force-added derived file with
  `COMPOSE_DERIVED_PATH_CONFLICT` before any merge/closing transition. A
  missing derived file during close(volumes) health/stop remains fail-closed in
  S1 (`SANDBOX_UNHEALTHY`/`SANDBOX_STOP_FAILED`); regeneration for close/stale
  files is S2.
- S1 resume compatibility (fail closed, owner decision):
  - `validateResumeSandboxPreflight` passes `interpolatedVars` to
    `scanManagedDotEnv`; validate new result fields.
  - In resume paths that would use the original compose without a
    `derivedComposeFile` record (record missing `derivedComposeFile` or fresh
    allocation when record is absent/destroyed), if the analyzed worktree
    original compose has `requiresDerivation: true` (a non-legacy published
    port, or literal `container_name` with no exact legacy token ports), throw
    `COMPOSE_DERIVED_RECORD_MISSING` with an actionable message before stack
    mutation. Legacy tokenized compose (`requiresDerivation: false`, including
    literal `container_name`) keeps using the original compose path unchanged.
    Full resume regeneration/port reallocation is S2.
- DI wiring: extend `buildContext` (`ctx.compose.deriveComposePath`,
  `ctx.compose.deriveCompose`; `ctx.git.getInfoExcludePath`,
  `ctx.git.ensureLocalExclude`, `ctx.git.removeLocalExclude`,
  `ctx.git.isTrackedAtRef`) via `pickModuleFn`; `withLocalExcludeLock` uses
  existing `ctx.state.withLock`; lifecycle preflight/resume validate new result
  fields with `COMPOSE_INVALID_RESULT`.

## Failure Handling Summary

| Situation | Behavior |
|---|---|
| Standard compose with plain short/long TCP ports and literal `container_name` | Preflight validates, start writes derived sibling, exclude keeps worktree clean, stack runs with `-f <derivedRel>`; original compose untouched. |
| Legacy tokenized compose | Accepted (D2=A), logical ports extracted, derived content normalized with preserved safe token message; `requiresDerivation` is false so legacy records without derived records resume via the original file. |
| Legacy tokenized compose with literal `container_name` | New starts derive and scope `container_name`; old records without `derivedComposeFile` resume via original (old unscoped behavior). |
| Block scalar contains `${SOWA_HOST_PORT_...}`, `LOOPBACK_IP`, or `${COMPOSE_PROJECT_NAME}` | Scalar content is scanned: `COMPOSE_INVALID_TOKEN` / `COMPOSE_LOOPBACK_IP`, and `COMPOSE_PROJECT_NAME` joins `interpolatedVars` (D1 `.env` check). |
| Malformed/out-of-position `SOWA_HOST_PORT` reference | `COMPOSE_INVALID_TOKEN` at preflight before mutation. |
| Anchors/aliases/flow style/tabs/multi-doc/unsupported structure | `COMPOSE_UNSUPPORTED_SYNTAX` with file/line/reason. |
| Ephemeral/ranged/UDP/IPv6/dynamic-interpolation/unknown long-syntax port | `COMPOSE_UDP_UNSUPPORTED` for supported-syntax UDP; otherwise `COMPOSE_UNSUPPORTED_PORT`. |
| Interpolated/invalid/duplicate/too-long `container_name` | `COMPOSE_INVALID_CONTAINER_NAME`. |
| `.env` defines `SOWA_HOST_PORT_*` | `COMPOSE_DOTENV_MANAGED_KEY` always (D1=A). |
| `.env` defines `COMPOSE_PROJECT_NAME` | Rejected only when original compose interpolates it; otherwise allowed. |
| `.env` defines `LOOPBACK_IP` | Allowed always; original compose referencing `LOOPBACK_IP` still fails `COMPOSE_LOOPBACK_IP`. |
| Derived path is the original compose, in `worktree.copy`, tracked at HEAD, or exists in main/worktree | `COMPOSE_DERIVED_PATH_CONFLICT` before mutation/overwrite. |
| Exclude write fails | `GIT_LOCAL_EXCLUDE_FAILED` (lock timeout `LOCK_TIMEOUT`); start rolls back, cleanup idempotent. |
| Derived write fails | Best-effort unlink partial file, `COMPOSE_DERIVED_WRITE_FAILED`; start rolls back. |
| Derived path still dirty after exclude write | `COMPOSE_DERIVED_NOT_IGNORED`; start rolls back. |
| Rollback with sandbox record absent or stack destroyed | No `down` call; cleanup tolerates missing file/block. |
| Rollback with sandbox record present and derived file missing | Regenerate derived from worktree original before `stopSandbox` (including `starting`); regeneration failure reports blocker and keeps `rolling_back`. |
| Another slice still uses the same derived path | Exclude entry kept until no other slice/sandbox record references it; different derived paths coexist as separate block entries. |
| Resume standard compose without derived record | `COMPOSE_DERIVED_RECORD_MISSING` before mutation for non-legacy ports or container-name-only standard compose; legacy tokenized compose (`requiresDerivation: false`, including literal `container_name`) resumes via original path. |
| Close(volumes) with missing derived file | S1 fail-closed (`SANDBOX_UNHEALTHY`/`SANDBOX_STOP_FAILED`); regeneration/stale handling is S2. |
| Cleanup exclude/remove fails in rollback/close | Propagate error (fail closed); state remains in recovery phase. |

## Acceptance Criteria

1. `scripts/slice/compose.mjs` exports `deriveComposePath`, `validateCompose`,
   `deriveCompose`, and `scanManagedDotEnv` with the behavior above: standard
   block-style compose accepted, legacy exact tokens accepted only in published
   host-port position, deterministic derived output with SOWA tokens and
   project-scoped literal `container_name`, D1 `.env` policy (`LOOPBACK_IP`
   always allowed in `.env`, `COMPOSE_PROJECT_NAME` conditional,
   `SOWA_HOST_PORT_*` always rejected), safe message/projectName validation and
   YAML escaping, and fail-closed errors for unsupported constructs with no
   secret leakage.
2. `scripts/slice/git.mjs` provides `getInfoExcludePath`,
   `ensureLocalExclude`, `removeLocalExclude`, and `isTrackedAtRef`: managed
   multi-entry info/exclude block with glob escaping, idempotent add/remove by
   exact normalized entry, atomic write, preservation of unrelated content and
   line endings, and `GIT_LOCAL_EXCLUDE_FAILED` errors.
3. Start preflight/execute and sandbox record/command use the derived file:
   original compose stays untouched, derived sibling is written after exclude
   installation and ownership checkpoint, pre-existing/tracked/copied derived
   path conflicts fail before mutation, worktree `git status` stays clean,
   `podman compose -f` uses the derived path with unchanged `-p`/managed env,
   and legacy records/configs fall back to the original compose path.
4. Rollback and close(volumes) use the derived file for stop/health commands,
   regenerate a missing derived file before `down` when needed, clean up the
   exclude entry/file idempotently without removing entries still needed by
   other slice/sandbox records, and reject force-added derived files on the
   slice branch before merge.
5. Resume compatibility fails closed with `COMPOSE_DERIVED_RECORD_MISSING` when
   a standard compose (`requiresDerivation: true`: non-legacy published ports
   or literal `container_name` with no legacy token ports) would run without a
   derived record; legacy tokenized compose (`requiresDerivation: false`,
   including literal `container_name`) continues to work via original;
   `scanManagedDotEnv` receives `interpolatedVars`; no new S2 lifecycle
   behavior is added.
6. DI wiring exposes the new compose/git helpers through `buildContext`, and
   preflight/resume validate new result fields with `COMPOSE_INVALID_RESULT`;
   `preflightStart` computes/validates `sliceId` and normalizes docs before
   sandbox preflight.
7. Unit tests cover transformer accept/reject matrix (including quoted
   numerics in short/long syntax, long-syntax key order, block-scalar scalar
   scanning of `SOWA_HOST_PORT`, `LOOPBACK_IP`, and `COMPOSE_PROJECT_NAME`
   including `#`-prefixed block-scalar lines, `$$` escaping, duplicates,
   structural error priority), `.env` policy, exclude helpers (multi-entry,
   escaping, round-trip), sandbox argv selection, end-to-end start with standard
   compose, derived path conflicts (including `worktree.copy`/existing file),
   preflight too-long derived `container_name` failure before mutation, rollback
   cleanup/regeneration, close(volumes) cleanup and fail-closed missing-derived
   behavior, tracked-derived-before-merge and reconcile, cleanup using slice
   record `derivedRel` when sandbox record is absent, legacy tokenized resume
   without `derivedComposeFile`, container-name-only standard compose resume
   fail-closed, and `EEXIST`/open failure never unlinking an existing derived
   file; updated existing tests pass; `npm run check` and `npm test` pass.
8. No changes to `skills/sowa-config`, `README.md`, `.sowa/config.json` schema,
   portproxy helper, plugin tools, or `slice exec`; live WSL Podman/portproxy/
   session move behavior remains `Not verified`.
