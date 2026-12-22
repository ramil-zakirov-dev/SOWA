# Slice Lock Recovery and Port Probe Resilience Design

## Context and Intent

A sandbox-enabled slice start through the OpenCode plugin left
`C:\Users\vkukm\AppData\Local\SOWA\allocations.lock` behind while the OpenCode
server restarted. Follow-up rollback and `slice recover` failed with
`LOCK_TIMEOUT` after 20 attempts because the lock file belonged to dead pid
4152 and `acquireLock` never checks whether its owner is still alive.

The long lock hold came from the default Windows port probe in
`scripts/slice/sandbox.mjs`: it ran
`spawnSync(process.execPath, ['-e', script, port])`. Inside the OpenCode plugin
runtime `process.execPath` is the OpenCode CLI binary, not Node, so every probe
launched OpenCode with `-e`, received `Help requested`, exited non-zero, and was
interpreted as "port busy". `selectPort` then walked the whole
`10000..65535` range while `allocateSandbox` held the global allocation lock
and blocked the event loop. Logs showed 608 failed probe spawns over 50
seconds before the server restart killed the holder.

The intent is to make sandbox allocation and lock acquisition survive both the
plugin runtime and crashed lock holders without changing slice workflow
semantics.

## Goals

- Replace the default port probes with asynchronous probes that do not depend
  on `process.execPath` being Node:
  - Windows loopback port availability is checked in-process with
    `node:net` bind/listen and a bounded timeout.
  - WSL port availability is checked with asynchronous `spawn('wsl', ...)`
    and the existing 10 second timeout.
- Keep the global allocation lock critical section short: perform IP/port
  probes outside the lock against a registry snapshot, then commit under the
  lock after re-validating that the slice key and chosen coordinates are still
  free; retry selection on conflict with a bounded retry count.
- Make `acquireLock` and its async path reclaim stale lock files left by dead
  processes, while still timing out on a lock held by a live process and not
  stealing a fresh malformed lock while its creator is still writing metadata.
- Preserve existing allocation determinism, registry schema, record shape,
  duplicate rejection, error codes/messages for existing failures, and
  lifecycle behavior.
- Add regression tests for stale lock reclamation, fresh malformed lock safety,
  Windows probe independence from `process.execPath`, async probe handling,
  probe-outside-lock behavior, and allocation commit conflict retry.

## Non-Goals

- No change to lock file location, lock metadata schema (`{pid, createdAt}`),
  slice state layout, allocation registry schema, deterministic hash ranges, or
  allocation record fields.
- No changes to CLI commands, plugin tool names, `.sowa/config.json` schema,
  compose derivation, portproxy, worktree handling, compaction, or lifecycle
  phases.
- No new runtime dependencies; SOWA remains zero-dependency ESM JavaScript,
  Node.js `>=20`.
- No live WSL/Podman/portproxy/OpenCode host verification in automated tests.
- No changes to `AGENTS.md`, `package.json`, `README.md`, or skill docs.

## Constraints and Verified Facts

- `scripts/slice/lifecycle.mjs` already invokes `ctx.sandbox.allocateSandbox`
  inside `await Promise.resolve(...)` at both call sites (slice start and
  resume), so returning a Promise from `allocateSandbox` does not require
  lifecycle changes.
- `scripts/slice/sandbox.mjs` currently exports a synchronous
  `allocateSandbox`; direct callers are lifecycle and
  `tests/slice/sandbox.test.mjs`. Lifecycle test harnesses wrap the real
  function and are awaited through lifecycle.
- `withLock` already selects the async path when the callback is an async
  function or `options.async === true`, and uses non-blocking `sleepAsync` for
  contention waits.
- `withGlobalAllocationLock` delegates to `withLock`; both slice locks and the
  global allocation lock use the same `acquireLock` / `acquireLockAsync` loop in
  `scripts/slice/state.mjs`.
- Allocation probes receive slice id and logical port; default probe currently
  is `createDefaultProbePort(wslDistro)` composed of synchronous
  `probeWindowsPortFree` and `probeWslPortFree`.
- Permanent checks in `AGENTS.md` are `npm run check` and `npm test`; there is
  no single-test command, linter, typechecker, build, or CI.
- `docs/` remains untracked; task commits include only files listed per task.
- Code comments must not cite specs, plans, docs, ADRs, or checklists.
- Modified files are UTF-8 without BOM, LF line endings, final newline.

## Approaches Considered

- **Chosen: async in-process port probe plus out-of-lock selection and stale
  lock reclamation.** Windows probing uses `node:net` bind/listen in the same
  process, WSL probing uses async `spawn`, allocation probes run outside the
  global lock with an atomic commit retry, and lock acquisition reclaims dead
  owner locks. This removes the plugin-runtime `process.execPath` assumption,
  avoids subprocess-per-candidate cost, cannot block the event loop during
  probes, and keeps the global lock held only for registry read/write.
- **Rejected: spawn an explicit `node` or PowerShell helper from the existing
  synchronous probe.** It still spawns a process per candidate, depends on
  host PATH/policy, and keeps the global lock held across external process
  execution.
- **Rejected: keep synchronous lock scope and only make the callback async
  while probing under the lock.** WSL probing can take seconds; holding a
  cross-repository lock for that duration can still time out concurrent
  recovery or starts across repositories.
- **Rejected: delete stale locks only when acquisition times out.** It avoids
  persistent deadlocks but waits for the full timeout and risks deleting a
  lock whose owner is alive but slow; PID liveness plus invalid-metadata grace
  is safer.

## Design

### 1. Stale lock reclamation in `scripts/slice/state.mjs`

- Keep lock creation via `fs.openSync(lockPath, 'wx')` with JSON metadata
  `{pid, createdAt}` and keep `release` unlinking the file.
- Add helpers:
  - process liveness via `process.kill(pid, 0)`: a normal return or `EPERM`
    means alive; `ESRCH`, a non-positive/non-integer pid, or a platform
    out-of-range/invalid-argument error means dead; any other unexpected error
    is treated as alive (conservative, leads to timeout rather than deleting a
    possibly live lock). Liveness checks never surface as `LOCK_FAILED`.
  - lock inspection returns stale when:
    - the lock file is missing (race; retry acquisition),
    - metadata has a valid positive integer pid and that process is dead,
    - metadata is unparseable/invalid and the file mtime is older than a
      5000 ms grace period; a fresh malformed lock is treated as held to avoid
      stealing a lock between `openSync` and metadata write.
  - reclaim serialization uses a sibling `<lockPath>.reclaim` directory created
    with atomic `mkdirSync`; after claiming, re-inspect the lock file and unlink
    it only if still stale, then remove the claim directory. A fresh existing
    claim directory is treated as another active reclaimer (no reclaim this
    attempt); an abandoned claim directory older than the same grace period is
    removed and the reclaimer retries claiming immediately. Tests must cover
    both fresh and aged claim directories.
- Both sync `acquireLock` and async `acquireLockAsync` share one create-attempt
  helper and stale reclaim behavior: after successful reclaim they immediately
  retry lock creation once; otherwise they wait per existing delay/attempt
  rules. Default `attempts` (20) and `delayMs` (50) stay unchanged.
- `LOCK_TIMEOUT` code and message remain unchanged. Locks held by a live
  process (including the current process) continue to time out.
- Because slice locks use the same lock functions, stale slice locks are
  reclaimed too.

### 2. Asynchronous probes and allocation in `scripts/slice/sandbox.mjs`

- Export `probeWindowsPortFree(port)`, an async function returning a Promise
  resolved to `true` when a `node:net` server can listen on `127.0.0.1:port`,
  and `false` on bind error or timeout (5000 ms). The server is closed before
  resolving; it never spawns a child process and never reads
  `process.execPath`.
- Export `probeWslPortFree(port, wslDistro, options = {})` as an async function
  using injectable `options.spawn` (defaults to `node:child_process.spawn`) and
  `options.timeoutMs` (defaults to 10000 ms). It spawns `wsl` with the existing
  args (`-d <distro>` when configured, `-e python3 -c <bind script> <port>`,
  `{ stdio: 'ignore', windowsHide: true }`); resolve `true` only on exit code 0,
  and `false` on non-zero exit, spawn error event, timeout, or synchronous
  spawn throw. The timer is cleared on every settlement and the child is
  killed on timeout. Remove the synchronous WSL probe.
- Export `createDefaultProbePort(wslDistro, deps = {})` returning an async
  probe with injectable `deps.probeWindows` and `deps.probeWsl` for tests
  (defaulting to `probeWindowsPortFree` and
  `(port) => probeWslPortFree(port, wslDistro, deps)`). It awaits the Windows
  probe first and only when free awaits the WSL probe, returning its boolean
  result.
- `callProbe` becomes async: await the probe return value (sync or Promise),
  coerce to boolean, and wrap thrown/rejected probe errors as
  `SANDBOX_PROBE_FAILED` with existing message shape
  (`<context>: <error.message>`) and details `{...context, error}`.
  `selectIp` and `selectPort` become async and await probes; selection order,
  hash offsets, ranges, and exhaustion errors remain unchanged.
- `allocateSandbox` keeps all argument/config validation synchronous and throws
  those errors synchronously as today; after validation it returns a Promise:
  1. Read the allocation registry snapshot and reject an existing slice key
     with `SANDBOX_ALLOCATION_EXISTS` (existing message/details
     `{sliceId, projectName}`) before probing.
  2. Select loopback IP and ports with awaited probes using the snapshot's used
     sets; probes run without the global allocation lock.
  3. Commit under `withGlobalAllocationLock` using the async path
     (`withLock` async mode): re-read the registry, reject a duplicate slice
     key with `SANDBOX_ALLOCATION_EXISTS` (existing message/details, not a
     conflict retry), and check the selected IP and ports against the fresh
     registry's used sets (no re-probe under the lock). When free, write the
     allocation entry and return the sandbox record.
  4. If the selected coordinates became used between snapshot and commit,
     discard the selection and retry from a fresh snapshot, up to 5 total
     commit attempts. After exhaustion throw `SliceError` with code
     `SANDBOX_ALLOCATION_CONFLICT`, message
     `Unable to commit sandbox allocation for slice "<sliceId>" after 5 attempt(s); selected coordinates changed concurrently`,
     and details `{sliceId, projectName, attempts: 5}`.
- Allocation record fields, registry entry fields, deterministic selection
  behavior, and `startedAt` timestamp generation via injected `now` remain
  equivalent; `startedAt` is computed for the committed record.
- `releaseSandboxAllocation` stays synchronous and benefits from stale lock
  reclamation through `withGlobalAllocationLock`.

### 3. Tests

- `tests/slice/state.test.mjs`:
  - stale lock with a dead pid is reclaimed by sync `acquireLock` and by
    async `withLock`, leaves no `.reclaim` directory, and metadata is replaced
    with current pid;
  - a fresh `.reclaim` directory blocks reclaim and times out, while an aged
    `.reclaim` directory is removed, reclaim succeeds, and no `.reclaim` or
    stale lock remains;
  - fresh invalid/empty lock times out without being removed; aged invalid
    lock is reclaimed;
  - existing live-holder contention test additionally asserts `code ===
    'LOCK_TIMEOUT'` and the exact message
    `Failed to acquire lock "<lockPath>" after 3 attempt(s); another operation holds it`
    with `details.attempts === 3` and `details.delayMs === 5`.
- `tests/slice/sandbox.test.mjs`:
  - update direct `allocateSandbox` success tests to await the Promise and
    update duplicate/exhaustion error assertions to await rejection;
  - argument validation errors remain synchronous (existing invalid
    `derivedComposeFile` test);
  - `probeWindowsPortFree` resolves `false` for an occupied loopback port and
    `true` for a free port even when `process.execPath` is overridden to a
    nonexistent path (restored in `finally`/`t.after`);
  - `probeWslPortFree` with an injected fake spawn covers exit code 0 -> `true`,
    non-zero exit -> `false`, error event -> `false`, synchronous spawn throw ->
    `false`, and timeout -> `false` without waiting 10 seconds;
  - `createDefaultProbePort` with injected probe functions does not call the
    WSL probe when the Windows probe returns `false`, and calls/returns the WSL
    probe result when the Windows probe returns `true`;
  - rewrite the existing test at `tests/slice/sandbox.test.mjs:79-151` from
    "under the global lock" to assert probes run *without* the global
    allocation lock present (both probe callbacks assert `existsSync(lockPath)
    === false`), while post-allocation lock cleanup and allocation assertions
    stay;
  - injected sync and async probe functions both work;
  - sync throw and rejected Promise from `probeIp` and `probePort` are wrapped
    as `SANDBOX_PROBE_FAILED` with message containing the context/error and
    details `{ip|port, sliceId[, logicalPort], error}`;
  - a registry change between snapshot and commit causes a conflict retry and a
    final allocation with different coordinates plus both registry entries;
  - exhausting commit conflict retries rejects with
    `SANDBOX_ALLOCATION_CONFLICT` and the exact message/details above;
  - a duplicate slice key detected at commit stage (concurrent allocation of
    the same slice after both snapshots were read) rejects with
    `SANDBOX_ALLOCATION_EXISTS`, not a conflict retry;
  - stale global allocation lock with a dead pid does not block
    `allocateSandbox` and is replaced/removed.
- Lifecycle and derived-compose tests continue to pass without production
  lifecycle changes because lifecycle awaits the allocation result.

## Acceptance Criteria

1. With `process.execPath` set to a nonexistent path, `probeWindowsPortFree`
   resolves `true` for a free loopback port and `false` for an occupied one,
   proving the default Windows probe does not rely on spawning
   `process.execPath`. `probeWslPortFree` and `createDefaultProbePort` branches
   are covered with injected fake spawn/probes.
2. `allocateSandbox` probes do not create or require the global allocation
   lock, commit writes under the lock, a concurrent registry conflict retries
   from a fresh snapshot and succeeds with unused coordinates, conflict
   exhaustion rejects with `SANDBOX_ALLOCATION_CONFLICT` (exact message and
   details), and a commit-stage duplicate rejects with
   `SANDBOX_ALLOCATION_EXISTS`.
3. Stale lock files from dead processes are reclaimed by sync and async lock
   acquisition with no leftover claim directory; fresh and aged `.reclaim`
   directories behave as specified; fresh malformed locks are not stolen while
   aged ones are reclaimed; live holder locks still time out with the existing
   `LOCK_TIMEOUT` code and exact message.
4. Existing `allocateSandbox` record/registry contracts, deterministic
   coordinates, duplicate rejection, sync throw/rejected-Promise probe failure
   wrapping as `SANDBOX_PROBE_FAILED`, and exhaustion errors are verified by
   updated tests.
5. `npm run check`, `npm test`, and `git diff --check` pass for each task and
   at slice verification.

## Decisions Made (Architect Calls)

- `allocateSandbox` becomes Promise-returning after synchronous validation;
  lifecycle already awaits it.
- Windows port probe timeout is 5000 ms; WSL probe keeps 10000 ms.
- Invalid lock metadata grace period and abandoned reclaim-directory grace
  period are 5000 ms.
- Allocation commit conflict limit is 5 attempts with new error code
  `SANDBOX_ALLOCATION_CONFLICT`, details `{sliceId, projectName, attempts: 5}`.
- Default lock attempts/delay stay 20 / 50 ms.
- Probe injection seams are exported optional parameters:
  `probeWslPortFree(port, wslDistro, { spawn, timeoutMs })` and
  `createDefaultProbePort(wslDistro, { probeWindows, probeWsl })`; production
  callers use defaults.

## Expected Not Verified

- Live WSL port probing, Podman compose startup/teardown, portproxy helper, and
  live OpenCode V2 host session behavior are not available in automated tests
  and must be reported as `Not verified`, never `PASS`.
