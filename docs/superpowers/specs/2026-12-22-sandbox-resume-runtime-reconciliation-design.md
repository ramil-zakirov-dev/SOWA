# Sandbox Resume Runtime Reconciliation Design (S1)

## Context and Intent

`slice resume` trusts the persisted `sandboxRecord.stackStatus === 'running'`
flag instead of checking the actual WSL/Podman runtime. In
`ensureResumeStackLocked` (`scripts/slice/lifecycle.mjs`), the `running` branch
only optionally calls `waitForHealth`, and `waitForHealth`
(`scripts/slice/sandbox.mjs`) returns immediately when `healthService` is
`null`. If the container was removed, stopped, or lost with WSL/Podman state,
resume still reports `active` and syncs portproxy rules while the stack is down.

The intent of S1 is to make `slice resume` verify that the expected compose
services actually have running containers; a live stack is preserved, and a
missing or exited stack is started idempotently before resume reports `active`.

## Goals

- Export a reusable sandbox runtime probe from `scripts/slice/sandbox.mjs`
  that determines live state from WSL/Podman without depending on
  `health_service` or on `podman-compose ps --format json`.
- In `slice resume`, when the persisted sandbox record says `running`, probe
  the runtime:
  - live stack: do not call `startSandbox`; keep the existing health-wait
    behavior when a health service is configured;
  - missing/exited stack: restart once through the existing `startAndWait`
    path (`startSandbox` -> `compose up -d`, persist `running`, health-wait
    when configured);
  - probe failure or invalid probe result: fail resume clearly and never report
    `active` or sync portproxy;
  - `startSandbox` failure during resume: fail clearly, persist
    `stackStatus: 'stopped'` on the sandbox record, and never report `active`.
- Keep non-running persisted statuses (`stopped`, `starting`), `destroyed`
  records, and missing records on their existing resume paths.
- Keep `slice status` record-based, and leave `closeSlice`, `abortSlice`,
  `teardownSlice`, discard, and recover behavior unchanged.
- Wire the new sandbox function through lifecycle dependency injection and
  update every fake sandbox runtime so unit tests never spawn real WSL.

## Non-Goals

- No runtime probing in `slice status`; status keeps returning persisted
  record fields.
- No reconciliation in `closeSlice`, `abortSlice`, `teardownSlice`, discard,
  or recover (the analogous close health-gate gap is a follow-up outside this
  stage).
- No config schema changes, no pre-start/build hook, no image freshness or
  mutable-image policy (S2), no compose analyzer changes, no per-slice image
  tag/digest pinning.
- No changes to `startSandbox`/`stopSandbox` argv, compose derivation, slice
  start, portproxy protocol, plugin tool schemas, CLI output, or lifecycle
  phase vocabulary (`starting`, `running`, `stopped`, `destroyed`).
- No changes to `README.md`, `skills/`, `AGENTS.md`, or contract guards.
- No new runtime dependencies; SOWA remains plain ESM JavaScript on Node.js
  `>=20`. No live WSL/Podman verification in automated tests.

## Constraints and Verified Facts

- Permanent checks in `AGENTS.md` are `npm run check` and `npm test`; there is
  no single-test command, linter, typechecker, build, or CI.
- `scripts/slice/lifecycle.mjs` `ensureResumeStackLocked` builds `startAndWait`
  which calls `ctx.sandbox.startSandbox`, writes the returned/derived record
  with `stackStatus: 'running'`, and conditionally calls
  `ctx.sandbox.waitForHealth` based on `shouldRunCloseHealthCheck` /
  `hasExplicitWaitForHealth`.
- When `sandboxRecord.stackStatus === 'running'`, the current resume branch only
  calls `waitForHealth` under those same gates; `waitForHealth` returns its
  input untouched when `healthService === null`
  (`scripts/slice/sandbox.mjs`, `readHealthService`).
- `scripts/slice/sandbox.mjs` `buildComposeCommand` produces
  `wsl [-d <distro>] --cd <worktreePath> -- env -u LOOPBACK_IP
  COMPOSE_PROJECT_NAME=<project> SOWA_HOST_PORT_<n>=<port>... podman compose
  -p <project> -f <composeFile> <composeArgs...>` and validates project name and
  port map through `buildManagedComposeEnv`. `executeCompose` is a synchronous
  wrapper using `normalizeDeps(deps).spawn ?? defaultSpawn`.
- `podman-compose 1.0.6` facts verified from its source:
  - `ps -q` runs `podman ps -a --format {{.ID}} --filter
    label=io.podman.compose.project=<project>`; `-a` includes stopped/exited
    containers, so it cannot prove liveness.
  - containers created by podman-compose carry both
    `io.podman.compose.project=<project>` and
    `com.docker.compose.service=<service>` labels.
  - `config --services` prints the service names one per line.
  - podman-compose itself uses `podman ps --filter
    label=io.podman.compose.project=<project> ... --format '{{ index .Labels
    "<key>"}}'` for label queries.
- Lifecycle dependency wiring: `buildContext` populates `ctx.sandbox` via
  `pickModuleFn`; `resolveSandboxInnerDeps` forwards `spawn`, `probePort`,
  `probeIp`, `sleep`, `now`, `timeoutMs`; `hasSandboxWrapperOverride` lists
  sandbox method names to gate health checks in tests.
- Fake sandbox runtime objects exist in
  `tests/slice/derived-lifecycle-harness.mjs`, `tests/slice/lifecycle-ops.test.mjs`,
  `tests/slice/lifecycle-close.test.mjs`, and
  `tests/slice/lifecycle-start.test.mjs`; new `ctx.sandbox.probeSandboxStack`
  must not fall through to the real module in unit tests.
- `slice.mjs` and `listStatus` read `sandbox.ip`, `sandbox.portMap`, and
  `sandbox.stackStatus` from persisted state; tests assert that exact status
  shape.
- Code comments must not cite specs, plans, docs, ADRs, or checklists. Modified
  files are UTF-8 without BOM, LF line endings, final newline.

## Approaches Considered

- **Chosen: two-step exact runtime probe in `sandbox.mjs` plus resume
  reconciliation using `startAndWait`.** Resolve expected service names with
  `buildComposeCommand(... composeArgs: ['config', '--services'])`, query
  running services with `wsl [-d <distro>] -- podman ps --filter
  label=io.podman.compose.project=<project> --filter status=running --format
  '{{ index .Labels "com.docker.compose.service"}}'`, and treat the stack as
  live only when every expected service appears among running service labels.
  This checks the exact expected services, uses the proven podman-compose 1.0.6
  labels, works with `health_service: null`, and fails closed on spawn/output
  errors.
- **Rejected: minimal single-query probe (`podman ps --filter label=... --filter
  status=running --format {{.Names}}`, non-empty means live).** Fewer spawns,
  but a multi-service stack with one missing container would still be reported
  live.
- **Rejected: `podman compose ps -q`.** In podman-compose 1.0.6 it passes `-a`
  and returns stopped/exited containers too, so it proves existence rather than
  running state; parsing the human table output is brittle.
- **Rejected: unconditional `compose up -d` on every resume without probing.**
  It hides the persisted-vs-runtime divergence, performs redundant stack
  operations on live stacks, would rerun any future S2 pre-start hook on every
  resume, and contradicts existing live-resume expectations.

## Design

### 1. `probeSandboxStack` in `scripts/slice/sandbox.mjs`

- Export synchronous
  `probeSandboxStack({ sandboxRecord, config, worktreePath, deps } = {})`
  returning
  `{ running: boolean, expectedServices: string[], runningServices: string[] }`.
- Validation and failure contracts:
  - non-object `sandboxRecord` throws `SliceError` with code
    `SANDBOX_INVALID_ARGS` and message
    `probeSandboxStack requires a sandbox record`;
  - config is read with `getSandboxConfig(config, 'probeSandboxStack')`;
  - project name/port map/worktree path are validated by the existing
    `buildComposeCommand` / `buildManagedComposeEnv` path;
  - `deps` uses `normalizeDeps(deps)` with `spawn` defaulting to
    `defaultSpawn`;
  - every spawn throw, `result.error`, non-zero exit, or missing/empty
    expected-service output throws `SliceError` with code
    `SANDBOX_STACK_PROBE_FAILED`. Message begins with
    `Sandbox stack probe for slice "<sliceId>" failed`; details include
    `{ sliceId, projectName, stage, command, args }` plus `status`, `stdout`,
    `stderr` for non-zero exits or `error` for spawn errors, where `stage` is
    `'expected_services'` or `'running_services'`.
- Expected services query:
  - build with `buildComposeCommand({ sandboxRecord, config, worktreePath,
    projectName: sandboxRecord.projectName, portMap: sandboxRecord.portMap,
    composeArgs: ['config', '--services'] })`;
  - run through the injected spawn; parse stdout lines by splitting on
    `\r?\n`, trimming, dropping empty lines, deduplicating and sorting;
  - empty expected-service list is a probe failure.
- Running services query:
  - build `wsl` arguments: prepend `-d <distro>` when `wslDistro` is
    configured, then `--`, `podman`, `ps`, `--filter`,
    `label=io.podman.compose.project=<project>`, `--filter`,
    `status=running`, `--format`,
    `{{ index .Labels "com.docker.compose.service"}}`;
  - run through the injected spawn; parse stdout lines the same way (an empty
    list is valid and means no running containers).
- `running` is true only when `expectedServices` is non-empty and every
  expected service is present in the running-service set. Both returned arrays
  are deduplicated and sorted strings. The probe never calls `waitForHealth`,
  never reads `healthService`, and never parses `compose ps` output.

### 2. Resume reconciliation in `scripts/slice/lifecycle.mjs`

- Add `probeSandboxStack` to `ctx.sandbox` in `buildContext` via
  `pickModuleFn(deps, 'sandbox', 'probeSandboxStack',
  sandboxModule.probeSandboxStack)`, and add `'probeSandboxStack'` to the
  method-name list in `hasSandboxWrapperOverride`.
- In `ensureResumeStackLocked`, keep the existing flow for missing records,
  `destroyed` records, and persisted statuses other than `running`. For an
  existing sandbox record with `stackStatus === 'running'`:
  1. Call
     `ctx.sandbox.probeSandboxStack({ sandboxRecord, config: current.config,
     worktreePath, deps: ctx.sandboxDeps })` through
     `await Promise.resolve(...)`.
  2. If the probe throws, rethrow `SliceError` unchanged or wrap other errors
     with code `SANDBOX_STACK_PROBE_FAILED` and context containing
     `Sandbox stack probe failed for slice "<sliceId>" during resume`.
  3. Require a plain-object result with boolean `running`; otherwise throw
     `SANDBOX_STACK_PROBE_FAILED` with an invalid-result message. No stack
     mutation or state write occurs before this validation.
  4. When `running === true`, keep the existing conditional `waitForHealth`
     call and persisted-record update; do not call `startSandbox`.
  5. When `running === false`, call the existing `startAndWait(sandboxRecord)`.
- In `startAndWait`, if `ctx.sandbox.startSandbox` throws or rejects, persist
  `{ ...recordToStart, stackStatus: 'stopped' }` via `ctx.state.writeSandbox`
  before rethrowing the existing wrapped error; a successful start still
  persists `running` exactly as today.
- Resume still syncs portproxy and updates the slice phase to `active` only
  after the stack step succeeds; probe/start failures leave the slice not
  `active` and do not sync portproxy.
- `listStatus`, `closeSlice`, `abortSlice`, `stopSandbox`, and `startSlice`
  production paths are unchanged.

### 3. Tests and test fakes

- `tests/slice/sandbox.test.mjs` add unit coverage for `probeSandboxStack`:
  all expected services running -> `running: true` with sorted unique arrays;
  empty running output and partial running subset -> `running: false`;
  extra/duplicate/blank lines are normalized; `healthService: null` does not
  change the result or the commands; exact `config --services` compose argv and
  exact `podman ps` argv with and without `wslDistro`; derived compose path and
  managed env propagate through the expected-services command; non-zero exit
  and spawn error for either stage throw `SANDBOX_STACK_PROBE_FAILED` with
  stage/details; empty expected-service output throws
  `SANDBOX_STACK_PROBE_FAILED`; invalid `sandboxRecord` throws
  `SANDBOX_INVALID_ARGS`.
- `tests/slice/lifecycle-ops.test.mjs` add resume coverage:
  persisted `running` + live probe preserves the stack (no `startSandbox`;
  submits `probeSandboxStack` with the stored record, recorded config,
  worktree path, and sandbox deps) and still returns `active`;
  persisted `running` + `health_service: null` + dead probe restarts the stack
  once through `startSandbox`, persists `running`, syncs portproxy, and returns
  `active`; persisted `running` + probe error rejects with
  `SANDBOX_STACK_PROBE_FAILED`, leaves phase/state unchanged, and does not
  start or sync portproxy; invalid probe result rejects the same way; dead
  probe + `startSandbox` rejection rejects with the existing start error and
  persists `stackStatus: 'stopped'`; persisted non-running status keeps calling
  `startSandbox` without a probe call.
- Update every fake sandbox runtime listed in Constraints to implement
  `probeSandboxStack` with a default live result
  (e.g. `{ running: true, expectedServices: ['postgres'], runningServices:
  ['postgres'] }`), recording the call and allowing per-test override (e.g.
  `onProbe` in `lifecycle-ops` and the derived lifecycle harness) so existing
  live-resume tests keep their no-start expectations and no test spawns real
  WSL.

## Acceptance Criteria

1. `probeSandboxStack` returns `{ running: true, expectedServices,
   runningServices }` only when every service from `podman compose config
   --services` has a running container label for project
   `io.podman.compose.project=<project>`; empty or partial running sets return
   `running: false`; results are sorted and unique.
2. Every probe spawn error, non-zero exit, or empty expected-service output
   fails closed with `SANDBOX_STACK_PROBE_FAILED` and stage/command details;
   the probe never depends on `health_service` or `compose ps` formatting.
3. `slice resume` with persisted `stackStatus: 'running'` calls the probe:
   live stack does not call `startSandbox`; dead/missing stack restarts once
   via `startAndWait`, persists `running`, syncs portproxy, and returns
   `active`; probe/start failure rejects, never returns `active`, and does not
   sync portproxy; failed start persists `stackStatus: 'stopped'`.
4. Resume with a persisted non-running sandbox status and all existing
   destroyed/missing/reallocated resume paths, close/abort flows, record-based
   `slice status`, and derived-compose lifecycle tests remain unchanged.
5. All fake sandbox runtimes implement `probeSandboxStack`; `npm run check`,
   `npm test`, and `git diff --check` pass.

## Decisions Made (Architect Calls)

- Two-step probe is used: `buildComposeCommand` with `config --services` plus a
  direct WSL `podman ps` label/status query; `podman compose ps -q` is rejected
  for liveness because podman-compose 1.0.6 adds `-a`.
- Probe result shape is `{ running, expectedServices, runningServices }` and
  the error code is `SANDBOX_STACK_PROBE_FAILED`.
- Probe runs only when the persisted sandbox status is `running`; other
  persisted statuses keep the existing start path.
- A failed `startSandbox` during resume persists `stackStatus: 'stopped'`.
- `slice status` remains record-based; `closeSlice` reconciliation is a
  follow-up outside this stage.

## Expected Not Verified

- Live WSL/Podman container state queries, real `podman compose up -d`
  restarts, portproxy sync, and live OpenCode V2 host session behavior are not
  available in automated tests and must be reported as `Not verified`, never
  `PASS`.
