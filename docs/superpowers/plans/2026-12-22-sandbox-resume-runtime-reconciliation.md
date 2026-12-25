# Sandbox Resume Runtime Reconciliation Implementation Plan (S1)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make `slice resume` verify that the expected sandbox compose services actually have running WSL/Podman containers instead of trusting persisted `stackStatus === 'running'`, restart missing/exited stacks idempotently, and fail closed with an honest persisted status when probing or starting fails.

**Architecture:** `scripts/slice/sandbox.mjs` exports a synchronous two-step `probeSandboxStack` (compose `config --services` through `buildComposeCommand` plus a direct WSL `podman ps` label/status query) with injectable spawn and fail-closed error remapping. `scripts/slice/lifecycle.mjs` wires the probe through `ctx.sandbox` and reconciles persisted `running` records inside `ensureResumeStackLocked`, preserving live stacks and restarting dead ones through the existing `startAndWait`; failed starts persist `stackStatus: 'stopped'`. All fake sandbox runtimes implement the new method.

**Tech Stack:** Node.js >=20 ESM, zero runtime dependencies, `node:test`, `node:fs`, `node:child_process`, mocked `wsl`/`podman` spawns.

**Spec:** `docs/superpowers/specs/2026-12-22-sandbox-resume-runtime-reconciliation-design.md`

**Stage framing:** `docs/superpowers/stages/2026-12-22-sandbox-lifecycle-integrity-framing.md`

## Global Constraints

- SOWA stays pure ESM JavaScript with zero runtime dependencies; Node.js `>=20` (`package.json` `engines.node`).
- Files allowed to change across this slice: `scripts/slice/sandbox.mjs`, `scripts/slice/lifecycle.mjs`, `tests/slice/sandbox.test.mjs`, `tests/slice/lifecycle-ops.test.mjs`, `tests/slice/derived-lifecycle-harness.mjs`, `tests/slice/lifecycle-close.test.mjs`, `tests/slice/lifecycle-start.test.mjs`.
- Do not edit `.sowa/config.json`, `scripts/config.mjs`, `scripts/slice/config.mjs`, `scripts/slice/compose.mjs`, `README.md`, `skills/`, `AGENTS.md`, `package.json`, CLI/plugin files, or S2 pre-start/image-policy behavior.
- Probe runs only when persisted `sandboxRecord.stackStatus === 'running'`; persisted `stopped`/`starting`, `destroyed` records, and missing records keep their existing resume paths. `slice status` remains record-based; close/abort/teardown/discard/recover remain unchanged.
- Validation errors from probe config/record/project/port-map helpers propagate with existing codes (`SANDBOX_INVALID_*`, `SANDBOX_INVALID_DEPS`). Runtime probe failures (spawn throw, `result.error`, non-zero exit, empty expected services) remap to `SANDBOX_STACK_PROBE_FAILED`; never pass through `SANDBOX_SPAWN_FAILED`.
- Probe is synchronous with the existing spawn contract and no new timeout; `deps.timeoutMs` is ignored and not required.
- Running-services query is direct `wsl [-d <distro>] -- podman ps --filter label=io.podman.compose.project=<project> --filter status=running --format '{{ index .Labels "com.docker.compose.service"}}'` without `-p`/compose env; the expected-services query uses `buildComposeCommand(... ['config', '--services'])`.
- Liveness is presence-based per expected service for long-lived services; replicas above one are not verified, extra containers ignored, exited one-off services count as not running.
- A failed `startAndWait` on any resume start path persists `stackStatus: 'stopped'` before rethrowing `SliceError` unchanged or wrapping non-`SliceError` as `SANDBOX_START_FAILED`.
- Every fake sandbox runtime object — factories, inline/partial overrides, and `forbiddenSandbox()` — implements `probeSandboxStack` so no unit test spawns real WSL.
- Automated tests never invoke live WSL, Podman, portproxy, or the OpenCode host.
- Code comments must not cite specs, plans, docs, ADRs, or checklists. All modified files are UTF-8 without BOM, LF, final newline.
- Task commits include only the files listed in each task.

## Review Focus

1. Probe command and output contract: exact `config --services` compose argv and exact `podman ps` argv with/without `wslDistro`; sorted unique arrays; multi-service partial and empty running output return `running: false`; `health_service: null` changes nothing; runtime failures remap to `SANDBOX_STACK_PROBE_FAILED` with stage/details while validation codes propagate unchanged — pinned by Task 1 tests.
2. Resume reconciliation: persisted `running` + live probe does not call `startSandbox`; dead/missing probe restarts once through `startAndWait`, persists `running`, syncs portproxy, returns `active`; probe error/invalid result fails closed without `startSandbox`/portproxy sync and leaves phase and `sandbox.stackStatus` unchanged; persisted non-running status skips probe; `listStatus` never calls probe — pinned by Task 2 tests.
3. Test-fake wiring: all four sandbox runtime factories plus inline/partial overrides and `forbiddenSandbox()` expose `probeSandboxStack`; derived/close/start/lifecycle suites keep passing without real WSL fallback — pinned by Task 2 updates and full suite.
4. Failed start persistence: `startAndWait` persists `stackStatus: 'stopped'` for both `SliceError` and non-`SliceError` rejections on running-dead, stopped/missing paths; existing error codes/messages stay unchanged — pinned by Task 3 tests.

## Verification Plan

- **Pipeline audit:** `READY (at bc87ec4fd48c26b9c536ffba239aa567841aac3e)`. Full audit re-run because `scripts/check-contracts.mjs` changed after prior base `468ecbfce4f808c9c04a677afbdd89fad12507f0`; owner-approved in-place `AGENTS.md` `## Checks` refresh committed at `bc87ec4fd48c26b9c536ffba239aa567841aac3e`, re-audit returned READY with mode `no changes`. `AGENTS.md` has Task-level and Slice-level sections.
- **Slice base:** `bc87ec4fd48c26b9c536ffba239aa567841aac3e` (current HEAD; parent of the Task 1 commit). Isolation is disabled (`.sowa/config.json` `worktree.enabled: false`, `sandbox.enabled: false`); work is committed directly on main by the orchestrator after each `task-verifier PASS`.
- **Task-level / Slice-level:** permanent commands from `AGENTS.md` `## Checks` — `npm run check`, `npm test`. Run both for each task and at slice verification; slice verification additionally runs `git diff --check bc87ec4fd48c26b9c536ffba239aa567841aac3e..HEAD` and the full permanent pipeline.
- **Not applicable:** permanent opt-outs from `AGENTS.md`: install (`none — zero runtime dependencies`), single test (`none — use npm test`), lint/format (`none`), typecheck (`none`), build (`none`), integration/E2E (`none`), CI (`none`).
- **Slice exceptions:** none.
- **Expected Not verified:** live WSL/Podman container state queries (including hanging WSL behavior since probe has no timeout), real `podman compose up -d` restarts, portproxy sync, and live OpenCode V2 host session/plugin behavior. Automated tests mock these boundaries; report `Not verified`, never `PASS`.

---

### Task 1: Export sandbox runtime probe

**Files:**
- Modify: `scripts/slice/sandbox.mjs`
- Modify: `tests/slice/sandbox.test.mjs`

**Interfaces:**
- Consumes: existing `SliceError`, `getSandboxConfig`, `normalizeDeps`, `buildComposeCommand`, `readWslDistro`, `PROJECT_NAME_PATTERN`, `defaultSpawn`, `invokeSpawn`/spawn conventions.
- Produces: `export function probeSandboxStack({ sandboxRecord, config, worktreePath, deps } = {}) -> { running: boolean, expectedServices: string[], runningServices: string[] }`.

- [ ] **Step 1: Write failing `probeSandboxStack` tests**

In `tests/slice/sandbox.test.mjs`, extend the sandbox import with `probeSandboxStack` and add tests using a fake `spawn(command, args)` that branches on args containing `compose`/`config`/`--services` versus `podman`/`ps`:

1. Single-service expected output (`postgres\n`) and running output (`postgres\n`) -> `{ running: true, expectedServices: ['postgres'], runningServices: ['postgres'] }`.
2. Multi-service expected output (`postgres\nredis\n`) with all services running, duplicate/blank/whitespace lines (` redis \n\npostgres\npostgres\n`) -> `running: true` and sorted unique arrays `['postgres', 'redis']`.
3. Multi-service expected output with only one running service (exited/stopped containers are absent from `status=running` output) and empty running output -> `running: false` with empty/single running arrays; expected services still listed.
4. Exact command contract: expected-services call uses `buildComposeCommand` argv with `compose`, `config`, `--services`, `-p <projectName>`, recorded derived/original compose path `-f`, managed env vars; `healthService: null` and a configured `healthService` produce identical calls/results. Running-services call is `command: 'wsl'` with args `['--', 'podman', 'ps', '--filter', 'label=io.podman.compose.project=<projectName>', '--filter', 'status=running', '--format', '{{ index .Labels "com.docker.compose.service"}}']`; with `wslDistro: 'Debian'` prepend `['-d', 'Debian']`.
5. Derived compose path (`derivedComposeFile: 'infra/.sowa-compose.generated.yml'`) propagates into the expected-services `-f` arg and record `derivedComposeFile` takes precedence over `composeFile`.
6. Runtime failures for each stage: spawn throw, returned `{ error: new Error('boom') }`, non-zero exit -> throw `SliceError` code `SANDBOX_STACK_PROBE_FAILED`, message matching `/Sandbox stack probe for slice "slice-one" failed/`, details `{ sliceId, projectName, stage, command, args }` plus `status`/`stdout`/`stderr` or `error`; `stage` is `expected_services` or `running_services`. Empty/blank expected-service stdout throws `SANDBOX_STACK_PROBE_FAILED` with `stage: 'expected_services'`.
7. Validation errors propagate unchanged: non-object/absent `sandboxRecord` -> `SANDBOX_INVALID_ARGS` matching `/requires a sandbox record/`; invalid `portMap` -> existing `SANDBOX_INVALID_PORT_MAP`; non-object config -> `SANDBOX_INVALID_ARGS`.

- [ ] **Step 2: Run tests to verify the new tests fail**

Run: `npm test`
Expected: FAIL — `probeSandboxStack` is not exported / new assertions fail; existing tests still pass.

- [ ] **Step 3: Implement `probeSandboxStack` in `scripts/slice/sandbox.mjs`**

- Validate `sandboxRecord` is a plain object, otherwise throw `SliceError('probeSandboxStack requires a sandbox record', { code: 'SANDBOX_INVALID_ARGS' })`.
- Read `const sandbox = getSandboxConfig(config, 'probeSandboxStack');`, `const options = normalizeDeps(deps);`, `const spawnFn = options.spawn ?? defaultSpawn;`.
- Build expected-services command with `buildComposeCommand({ sandboxRecord, config, worktreePath, projectName: sandboxRecord.projectName, portMap: sandboxRecord.portMap, composeArgs: ['config', '--services'] })` so existing project/port-map/record/worktree validation runs and propagates unchanged.
- Run each spawn via an internal helper that calls `spawnFn(command, args, { encoding: 'utf8', windowsHide: true })`, catches synchronous throws and non-object results/result.error, remaps them (never `SANDBOX_SPAWN_FAILED`) and non-zero statuses to `SliceError` with code `SANDBOX_STACK_PROBE_FAILED`, message starting `Sandbox stack probe for slice "<sliceId>" failed`, and details `{ sliceId, projectName, stage, command, args, ... }` (`status`, `stdout`, `stderr` or `error`).
- Parse service output into sorted unique non-empty trimmed lines by splitting on `/\r?\n/`; empty expected list throws `SANDBOX_STACK_PROBE_FAILED` (`stage: 'expected_services'`); empty running list is valid.
- Build running command `command: 'wsl'`, args `[-d <distro> when configured, '--', 'podman', 'ps', '--filter', 'label=io.podman.compose.project=<projectName>', '--filter', 'status=running', '--format', '{{ index .Labels "com.docker.compose.service"}}']`; dispatch `stage: 'running_services'`.
- Return `{ running, expectedServices, runningServices }` where `running` is `expectedServices.length > 0 && expectedServices.every((service) => runningSet.has(service))`. Do not read `healthService`, call `waitForHealth`, or pass a timeout.

- [ ] **Step 4: Run tests and contract check**

Run:
```bash
npm test
npm run check
```
Expected: `npm test` passes all tests; `npm run check` prints `sowa check-contracts: ok (6 agents, 1 skill, workflow.md)`.

- [ ] **Step 5: Commit**

```bash
git add -- scripts/slice/sandbox.mjs tests/slice/sandbox.test.mjs
git commit -m "feat(slice): add sandbox runtime probe"
```

---

### Task 2: Reconcile sandbox runtime state on resume

**Files:**
- Modify: `scripts/slice/lifecycle.mjs`
- Modify: `tests/slice/lifecycle-ops.test.mjs`
- Modify: `tests/slice/derived-lifecycle-harness.mjs`
- Modify: `tests/slice/lifecycle-close.test.mjs`
- Modify: `tests/slice/lifecycle-start.test.mjs`

**Interfaces:**
- Consumes: `probeSandboxStack` from `scripts/slice/sandbox.mjs`; existing `ensureResumeStackLocked`, `startAndWait`, `waitForHealth`, `toSliceError`, `hasSandboxWrapperOverride`, `pickModuleFn`.
- Produces: `ctx.sandbox.probeSandboxStack` wiring, `'probeSandboxStack'` in `hasSandboxWrapperOverride`, resume branch that calls the probe only for persisted `stackStatus === 'running'` and restarts dead stacks through `startAndWait`.

- [ ] **Step 1: Update fakes and write failing resume tests**

In `tests/slice/lifecycle-ops.test.mjs`:

1. Extend `createFakeSandboxRuntime` with `onProbe` option and method:
   ```js
   probeSandboxStack: (args) => {
     calls.push({ name: 'probeSandboxStack', args });
     if (onProbe) return onProbe(args);
     return { running: true, expectedServices: ['postgres'], runningServices: ['postgres'] };
   },
   ```
   Add pass-through option in `setupActiveSlice` / helper fixtures so tests can override probe behavior without skipping other fake sandbox methods.
2. Add resume tests:
   - persisted `running` + live probe (`running: true`) -> one `probeSandboxStack` call with stored record, recorded `config`, worktree path, and sandbox deps; zero `startSandbox`/`stopSandbox`; health wait behavior unchanged (configured service -> 1 call); portproxy `syncPortproxy` called; returned phase `active` and record preserved.
   - persisted `running` + `configOverrides: { healthService: null }` + dead probe (`running: false`, empty/partial running services) -> one probe call, one `startSandbox` call with the stored record, persisted sandbox `stackStatus: 'running'`, portproxy synced, returned phase `active`.
   - persisted `running` + probe throws `SliceError` (e.g. `SANDBOX_STACK_PROBE_FAILED`) -> resume rejects with the same error; probe failure leaves slice phase and `sandbox.stackStatus` unchanged (derived preflight bookkeeping may still have run), no `startSandbox`/`stopSandbox`, no `syncPortproxy`.
   - persisted `running` + probe throws non-`SliceError` -> rejects with `SANDBOX_STACK_PROBE_FAILED` and message containing `Sandbox stack probe failed for slice "<sliceId>" during resume`; no stack start/portproxy sync.
   - persisted `running` + invalid probe result (`null`, `{ running: 'yes' }`) -> rejects `SANDBOX_STACK_PROBE_FAILED` matching `/invalid result/`; no start/sync.
   - persisted non-running status (abort with `onFailed: 'containers'` -> `stopped`) -> resume calls `startSandbox` and never calls `probeSandboxStack`.
   - `listStatus` remains record-based: with a probe override that throws if called, listing slices returns persisted `sandbox.stackStatus` fields and never invokes probe.
3. Update all fake sandbox runtimes:
   - `tests/slice/derived-lifecycle-harness.mjs` `createFakeSandboxRuntime`: add recording `probeSandboxStack` with default live result and optional `onProbe`; do not add event entries that break existing event-order assertions.
   - `tests/slice/lifecycle-close.test.mjs` and `tests/slice/lifecycle-start.test.mjs` runtime factories: add default live `probeSandboxStack` recording calls.
   - `tests/slice/lifecycle-start.test.mjs` `forbiddenSandbox()` and inline/partial `sandbox:` objects (including preflight-only overrides): add `probeSandboxStack: forbiddenDep('probeSandboxStack')` for start-only paths or default live where the object serves resume; ensure every partial `sandbox` override that includes sandbox methods also includes `probeSandboxStack`.
   - Verify inline overrides in `lifecycle-ops` that spread `fixture.deps.sandbox` inherit the probe; add it where an object is built from scratch.

- [ ] **Step 2: Run tests to verify the new tests fail**

Run: `npm test`
Expected: FAIL — new live-resume test observes no probe call; dead-probe test observes zero `startSandbox`; probe-error/invalid-result tests do not reject as specified.

- [ ] **Step 3: Implement probe wiring and resume reconciliation in `scripts/slice/lifecycle.mjs`**

- In `buildContext` `sandbox` section add:
  ```js
  probeSandboxStack: pickModuleFn(
    deps,
    'sandbox',
    'probeSandboxStack',
    sandboxModule.probeSandboxStack,
  ),
  ```
- Add `'probeSandboxStack'` to the method-name loop in `hasSandboxWrapperOverride`.
- In `ensureResumeStackLocked`, replace the `sandboxRecord.stackStatus === 'running'` branch body with:
  1. invoke `ctx.sandbox.probeSandboxStack({ sandboxRecord, config: current.config, worktreePath, deps: ctx.sandboxDeps })` inside `await Promise.resolve(...)`;
  2. on throw, rethrow `SliceError` unchanged (including probe validation codes such as `SANDBOX_INVALID_PORT_MAP`) or wrap others via `toSliceError(err, 'SANDBOX_STACK_PROBE_FAILED', \`Sandbox stack probe failed for slice "${sliceId}" during resume\`)`;
  3. require `isPlainObject(probe) && typeof probe.running === 'boolean'`, otherwise throw `SliceError` code `SANDBOX_STACK_PROBE_FAILED` message ``Sandbox stack probe for slice "${sliceId}" returned an invalid result`` with details `{ sliceId }`;
  4. if `probe.running === false`, call `await startAndWait(sandboxRecord)`;
  5. if `probe.running === true`, keep the existing conditional `waitForHealth` block and persisted-record update unchanged.
- Keep the `else` branch (`await startAndWait(sandboxRecord)`) for persisted non-running statuses and keep missing/destroyed/allocation handling unchanged.

- [ ] **Step 4: Run tests and contract check**

Run:
```bash
npm test
npm run check
```
Expected: `npm test` passes all tests (including updated fakes and new resume cases); `npm run check` prints `sowa check-contracts: ok (6 agents, 1 skill, workflow.md)`.

- [ ] **Step 5: Commit**

```bash
git add -- scripts/slice/lifecycle.mjs tests/slice/lifecycle-ops.test.mjs tests/slice/derived-lifecycle-harness.mjs tests/slice/lifecycle-close.test.mjs tests/slice/lifecycle-start.test.mjs
git commit -m "fix(slice): reconcile sandbox runtime state on resume"
```

---

### Task 3: Persist stopped status after failed resume start

**Files:**
- Modify: `scripts/slice/lifecycle.mjs`
- Modify: `tests/slice/lifecycle-ops.test.mjs`

**Interfaces:**
- Consumes: existing `startAndWait`, `ctx.state.writeSandbox`, `SliceError`, `toSliceError`.
- Produces: failed `startSandbox` during resume persists `{ ...recordToStart, stackStatus: 'stopped' }` before rethrowing `SliceError` unchanged or wrapping non-`SliceError` as `SANDBOX_START_FAILED`.

- [ ] **Step 1: Write failing failed-start persistence tests**

In `tests/slice/lifecycle-ops.test.mjs` add tests using persisted `running` slice + dead probe + failing `startSandbox`:

1. `startSandbox` throws a `SliceError` (e.g. `new SliceError('stack unavailable', { code: 'SANDBOX_START_FAILED' })`) -> resume rejects with that `SliceError` code/message; sandbox record persisted with `stackStatus: 'stopped'` while keeping `ip`, `portMap`, `projectName`, `derivedComposeFile`; no `syncPortproxy`; slice phase stays unchanged.
2. `startSandbox` throws a non-`SliceError` (`new Error('start exploded')`) -> resume rejects with code `SANDBOX_START_FAILED` and message containing `Failed to start sandbox stack for slice "<sliceId>" during resume: start exploded`; sandbox record persisted with `stackStatus: 'stopped'`; no portproxy sync.
3. Missing-record resume path (`onFailed: 'volumes'` abort -> no sandbox record; resume allocates fresh record; `startSandbox` throws) -> the persisted newly allocated sandbox record has `stackStatus: 'stopped'` and resume rejects with the start error.

- [ ] **Step 2: Run tests to verify the new tests fail**

Run: `npm test`
Expected: FAIL — persisted sandbox record keeps the prior `running`/`starting` status instead of `stopped`.

- [ ] **Step 3: Implement persistence in `startAndWait` catch**

In `ensureResumeStackLocked`'s `startAndWait`, inside the `catch (err)` around `ctx.sandbox.startSandbox`:
```js
} catch (err) {
  ctx.state.writeSandbox(paths, sliceId, { ...recordToStart, stackStatus: 'stopped' });
  if (err instanceof SliceError) throw err;
  throw toSliceError(
    err,
    'SANDBOX_START_FAILED',
    `Failed to start sandbox stack for slice "${sliceId}" during resume`,
  );
}
```
Keep the success path (write returned record with `running`, conditional `waitForHealth`) unchanged.

- [ ] **Step 4: Run tests and contract check**

Run:
```bash
npm test
npm run check
```
Expected: `npm test` passes all tests; `npm run check` prints `sowa check-contracts: ok (6 agents, 1 skill, workflow.md)`.

- [ ] **Step 5: Commit**

```bash
git add -- scripts/slice/lifecycle.mjs tests/slice/lifecycle-ops.test.mjs
git commit -m "fix(slice): persist stopped status after failed resume start"
```
