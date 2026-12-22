# Slice Lock Recovery and Port Probe Resilience Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reclaim stale SOWA locks left by dead processes and make sandbox port probing async, plugin-runtime safe, and outside the global allocation lock.

**Architecture:** `scripts/slice/state.mjs` keeps the `{pid, createdAt}` lock format and adds PID-liveness stale reclamation serialized by a sibling `.reclaim` directory for both sync and async lock acquisition. `scripts/slice/sandbox.mjs` replaces `process.execPath`-based synchronous port probing with async in-process `node:net` bind probes and async `wsl` spawning, exposes probe injection seams, then changes `allocateSandbox` to probe from a registry snapshot outside the lock and commit atomically under the lock with bounded conflict retries.

**Tech Stack:** Node.js >=20 ESM, zero runtime dependencies, `node:test`, `node:fs`, `node:net`, `node:child_process`.

**Spec:** `docs/superpowers/specs/2026-12-22-slice-lock-and-port-probe-resilience-design.md`

## Global Constraints

- SOWA stays pure ESM JavaScript with zero runtime dependencies; Node.js `>=20`.
- Only these files may change: `scripts/slice/state.mjs`, `scripts/slice/sandbox.mjs`, `tests/slice/state.test.mjs`, `tests/slice/sandbox.test.mjs`.
- Do not edit `scripts/slice/lifecycle.mjs`, CLI/plugin files, `.sowa/config.json`, `AGENTS.md`, `package.json`, README, skills, or other tests.
- Keep lock paths, lock metadata shape `{pid, createdAt}`, allocation registry schema, deterministic IP/port selection, allocation record fields, and existing error codes/messages unchanged except the added `SANDBOX_ALLOCATION_CONFLICT`.
- Default lock attempts/delay stay `20` / `50` ms.
- Stale grace period is `5000` ms; Windows probe timeout is `5000` ms; WSL probe timeout is `10000` ms; allocation commit attempts are `5`.
- `allocateSandbox` validates arguments/config synchronously, then returns a Promise; runtime errors reject the Promise.
- Spec/plan documents remain untracked under `docs/`; task commits include only files listed in each task.
- Code comments must not cite specs, plans, docs, ADRs, or checklists.
- All modified files are UTF-8 without BOM, LF, final newline.
- Automated tests never invoke live WSL, Podman, portproxy, or the OpenCode host.

## Review Focus

1. Lock owned by a live process must not be stolen, while a lock owned by a dead pid must be reclaimed immediately in both sync `acquireLock` and async `withLock`; pinned by the updated live-holder `LOCK_TIMEOUT` assertions and new stale-reclaim tests in Task 1.
2. A fresh malformed/empty lock created between `openSync('wx')` and metadata write must not be deleted, while an aged malformed lock must be reclaimed; pinned by the fresh/aged invalid-metadata test in Task 1.
3. An abandoned `<lock>.reclaim` directory from a crashed reclaimer must block only while fresh and be cleared after the grace period; pinned by the fresh/aged reclaim-directory test in Task 1.
4. Under an OpenCode/Bun-like runtime where `process.execPath` is not Node, the default Windows probe must still detect free/occupied loopback ports without spawning `process.execPath`; pinned by the overridden-`process.execPath` test in Task 2.
5. Probe failures (sync throw and rejected Promise), WSL probe error/timeout branches, and concurrent registry changes between snapshot and commit must fail/retry deterministically; pinned by probe failure, fake-spawn WSL, conflict retry/exhaustion, and commit-duplicate tests in Tasks 2 and 3.

## Verification Plan

- **Pipeline audit:** `skipped (unchanged since 468ecbfce4f808c9c04a677afbdd89fad12507f0)`. `AGENTS.md` `## Checks` already has Task-level and Slice-level sections; `git diff 468ecbfce4f808c9c04a677afbdd89fad12507f0..HEAD --stat -- package.json AGENTS.md .gitattributes .github .gitlab-ci.yml` is empty and the changed-file list since that audit-base contains no pipeline manifests/configs or permanent checks edits. Stage framing skipped: single isolated bugfix slice, not a multi-slice stage.
- **Slice base:** `321fec2f8c6bdf604efebd220a5163fd7254d3af` (current HEAD; parent of the Task 1 commit). Isolation is disabled (`.sowa/config.json` `worktree.enabled: false`, `sandbox.enabled: false`); work is committed directly on main by the orchestrator after each `task-verifier PASS`.
- **Task-level / Slice-level:** permanent commands from `AGENTS.md` `## Checks` — `npm run check`, `npm test`. Run both for each task and at slice verification; slice verification additionally runs `git diff --check 321fec2f8c6bdf604efebd220a5163fd7254d3af..HEAD` and the full permanent pipeline.
- **Not applicable:** permanent opt-outs from `AGENTS.md`: install (`none — zero runtime dependencies`), single test (`none — use npm test`), lint/format (`none`), typecheck (`none`), build (`none`), integration/E2E (`none`), CI (`none`).
- **Slice exceptions:** none.
- **Expected Not verified:** live WSL port probing, live Podman compose startup/teardown, portproxy helper behavior, and live OpenCode V2 host session/plugin behavior. Automated tests mock these boundaries; report as `Not verified`, never `PASS`.

---

### Task 1: Reclaim stale lock files from dead owners

**Files:**
- Modify: `scripts/slice/state.mjs`
- Modify: `tests/slice/state.test.mjs`

**Interfaces:**
- Consumes: existing `acquireLock`, `acquireLockAsync` (internal), `withLock`, `withGlobalAllocationLock`, `LOCK_TIMEOUT`/`LOCK_FAILED` error codes, and metadata `{pid, createdAt}`.
- Produces: internal helpers `isProcessAlive(pid)`, `inspectLockState(lockPath)`, `tryClaimReclaimDirectory(claimPath)`, `reclaimStaleLock(lockPath)`, `tryCreateLock(lockPath)`; no new public exports.

- [ ] **Step 1: Write failing lock-reclaim tests**

In `tests/slice/state.test.mjs`:

1. Update the existing `acquireLock creates metadata, rejects contention with lock path, and releases idempotently` contention assertion to also check:
   ```js
   assert.equal(err.code, 'LOCK_TIMEOUT');
   assert.equal(
     err.message,
     `Failed to acquire lock "${lockPath}" after 3 attempt(s); another operation holds it`,
   );
   assert.equal(err.details.attempts, 3);
   assert.equal(err.details.delayMs, 5);
   assert.equal(err.details.lockPath, lockPath);
   ```
2. Add `test('acquireLock reclaims a stale lock left by a dead process', (t) => ...)`:
   - create `lockPath` under a temp root, `fs.mkdirSync(path.dirname(lockPath), { recursive: true })`, write JSON `{ pid: 2147483647, createdAt: '2026-12-22T00:00:00.000Z' }`;
   - `const release = acquireLock(lockPath, { attempts: 1, delayMs: 0 });`;
   - assert metadata pid equals `process.pid`, release, assert `!fs.existsSync(lockPath)` and `!fs.existsSync(`${lockPath}.reclaim`)`.
3. Add `test('withLock async path reclaims a stale lock left by a dead process', async (t) => ...)`:
   - write the same dead-pid lock; call `await withLock(lockPath, async () => { assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid, process.pid); return 'ok'; }, { attempts: 1, delayMs: 0 })`;
   - assert result `'ok'`, lock absent, `.reclaim` absent.
4. Add `test('acquireLock reclaims aged invalid lock metadata but not fresh invalid metadata', (t) => ...)`:
   - write an empty lock file; assert `acquireLock(lockPath, { attempts: 1, delayMs: 0 })` throws `LOCK_TIMEOUT` and the file still exists;
   - overwrite with `'{broken'`, set `fs.utimesSync(lockPath, old, old)` with `old = new Date(Date.now() - 60000)`;
   - assert `acquireLock(lockPath, { attempts: 1, delayMs: 0 })` succeeds, metadata pid equals `process.pid`, release removes lock.
5. Add `test('reclaim directories block fresh reclaim and are cleared when aged', (t) => ...)`:
   - write dead-pid lock; create `${lockPath}.reclaim` directory;
   - assert `acquireLock(lockPath, { attempts: 1, delayMs: 0 })` throws `LOCK_TIMEOUT` and lock file still contains dead pid;
   - age the claim directory with `fs.utimesSync(claimDir, old, old)`;
   - assert `acquireLock(lockPath, { attempts: 1, delayMs: 0 })` succeeds (replaces lock), release, and both lock and `.reclaim` are absent.

- [ ] **Step 2: Run tests to verify the new tests fail**

Run: `npm test`
Expected: FAIL — new stale-reclaim tests throw `LOCK_TIMEOUT` instead of reclaiming (and/or missing expected behavior); existing tests still pass.

- [ ] **Step 3: Implement stale lock detection and reclamation in `scripts/slice/state.mjs`**

Add constants:
```js
const STALE_LOCK_GRACE_MS = 5000;
const LOCK_RECLAIM_SUFFIX = '.reclaim';
```

Add internal helpers:

1. `isProcessAlive(pid)`:
   - return `false` for non-integer, `<= 0`, or `> 0xffffffff`;
   - `process.kill(pid, 0)` normal return or `EPERM` -> `true`;
   - `ESRCH`, `EINVAL`, `ERR_INVALID_ARG_TYPE`, `ERR_OUT_OF_RANGE` -> `false`;
   - any other error -> `true` (conservative).
2. `inspectLockState(lockPath)` returning `'missing' | 'stale' | 'alive' | 'malformed-fresh' | 'unknown'`:
   - `statSync`/`readFileSync` ENOENT -> `'missing'`; other read/stat errors -> `'unknown'`;
   - parse JSON; if plain object with positive integer `pid`, return `isProcessAlive(pid) ? 'alive' : 'stale'`;
   - otherwise return `Date.now() - stat.mtimeMs > STALE_LOCK_GRACE_MS ? 'stale' : 'malformed-fresh'`.
3. `tryClaimReclaimDirectory(claimPath)`:
   - try `fs.mkdirSync(claimPath)` -> `true`;
   - on `EEXIST`: if `statSync(claimPath)` mtime age `<= STALE_LOCK_GRACE_MS` return `false`; if older, best-effort `fs.rmdirSync(claimPath)`, retry `fs.mkdirSync(claimPath)` once and return success boolean; any other error returns `false`.
4. `reclaimStaleLock(lockPath)`:
   - inspect; only proceed for `'stale'` or `'missing'`, otherwise return `false`;
   - claim sibling `${lockPath}${LOCK_RECLAIM_SUFFIX}` via `tryClaimReclaimDirectory`; if not claimed return `false`;
   - under the claim, re-inspect; if `'stale'` or `'missing'`, unlink lock ignoring ENOENT and return `true` (if unlink fails with another error return `false`); otherwise return `false`;
   - always remove claim directory with `fs.rmdirSync` best-effort in `finally`.
5. `tryCreateLock(lockPath)`:
   - try `createLockFile(lockPath)` and return `makeRelease(lockPath)`;
   - catch `EEXIST` return `null`;
   - catch other errors throw `lockFailure(err, lockPath)`.

Update `acquireLock` and `acquireLockAsync` loops identically:
```js
for (let attempt = 1; attempt <= options.attempts; attempt += 1) {
  const release = tryCreateLock(resolvedPath);
  if (release) return release;
  if (reclaimStaleLock(resolvedPath)) {
    const reclaimedRelease = tryCreateLock(resolvedPath);
    if (reclaimedRelease) return reclaimedRelease;
  }
  if (attempt < options.attempts) {
    // sync: sleepSync(options.delayMs)
    // async: if (options.delayMs > 0) await sleepAsync(options.delayMs)
  }
}
throw lockTimeoutError(resolvedPath, options);
```
Keep `normalizeLockOptions`, `createLockFile`, `makeRelease`, `lockFailure`, `lockTimeoutError`, `DEFAULT_LOCK_ATTEMPTS = 20`, `DEFAULT_LOCK_DELAY_MS = 50` unchanged in behavior/message.

- [ ] **Step 4: Run tests and contract check**

Run:
```bash
npm test
npm run check
```
Expected: `npm test` passes all tests; `npm run check` prints `sowa check-contracts: ok (6 agents, 1 skill, workflow.md)`.

- [ ] **Step 5: Commit**

```bash
git add -- scripts/slice/state.mjs tests/slice/state.test.mjs
git commit -m "fix(slice): reclaim stale state locks from dead owners"
```

---

### Task 2: Make default port probes async and plugin-runtime safe

**Files:**
- Modify: `scripts/slice/sandbox.mjs`
- Modify: `tests/slice/sandbox.test.mjs`

**Interfaces:**
- Consumes: existing `allocateSandbox`, `createDefaultProbePort`, `probePort`/`probeIp` dependency injection, `SliceError`, `withGlobalAllocationLock`.
- Produces:
  - `export const probeWindowsPortFree = (port) => Promise<boolean>`
  - `export const probeWslPortFree = (port, wslDistro, options = {}) => Promise<boolean>` with optional `options.spawn` and `options.timeoutMs`
  - `export const createDefaultProbePort = (wslDistro, deps = {}) => (port) => Promise<boolean>` with optional `deps.probeWindows` / `deps.probeWsl`
  - async internal `callProbe`, `selectIp`, `selectPort`
  - `allocateSandbox` keeps synchronous validation and returns a Promise; it still holds the global allocation lock around probes and write in this task (out-of-lock commit is Task 3).

- [ ] **Step 1: Write failing probe and async-allocation tests**

In `tests/slice/sandbox.test.mjs`:

1. Add `import net from 'node:net';` and `import { EventEmitter } from 'node:events';`; extend the sandbox import with `probeWindowsPortFree`, `probeWslPortFree`, `createDefaultProbePort`; add `const assertSliceErrorAsync = async (fn, pattern, code) => { await assert.rejects(fn, (err) => { ...same checks as assertSliceError... }); };`.
2. Update every successful `allocateSandbox(...)` call in this file to `await allocateSandbox(...)` inside `async (t) =>` tests, and convert duplicate/exhaustion assertions to `await assertSliceErrorAsync(async () => allocateSandbox(...), ...)`. Keep the invalid `derivedComposeFile` test using synchronous `assertSliceError(() => allocateSandbox(...))` because argument validation remains synchronous.
3. Add `test('probeWindowsPortFree checks loopback bind availability without process.execPath', async (t) => ...)`:
   - open a TCP server on `127.0.0.1:0` to get an occupied port; open/close another to obtain a free port;
   - override `process.execPath` via `Object.defineProperty(process, 'execPath', { value: path.join(os.tmpdir(), 'sowa-missing-node'), configurable: true, writable: true })` and restore in `t.after`;
   - assert `await probeWindowsPortFree(occupiedPort) === false`, `await probeWindowsPortFree(freePort) === true`; close servers in `t.after`.
4. Add `test('probeWslPortFree maps spawn exit, error, throw, and timeout to boolean', async (t) => ...)` using a fake child `EventEmitter` with a `kill` spy:
   - exit 0 -> `true`; assert spawn called with `'wsl'` and args containing `'-d', 'Ubuntu', '-e', 'python3', '-c', <script>, '5432'` and `{ stdio: 'ignore', windowsHide: true }`;
   - exit 1 -> `false`; emit `'error'` -> `false`; spawn function throws -> `false`; never-emitting child with `timeoutMs: 20` -> `false` and `kill` called; all with timeouts cleared/no long waits.
5. Add `test('createDefaultProbePort skips WSL probe when Windows probe is busy', async () => ...)`:
   - inject `probeWindows` returning `false` and `probeWsl` recording calls returning `true`; assert result `false` and only Windows probe called;
   - inject `probeWindows` returning `true` and `probeWsl` returning `'yes'` after recording; assert result `true` and WSL probe called with the port.
6. Add `test('allocateSandbox wraps sync throw and rejected Promise from probes as SANDBOX_PROBE_FAILED', async (t) => ...)`:
   - cases: `probeIp` sync throw `new Error('ip boom')`, `probeIp` `async () => { throw new Error('ip boom'); }`, `probePort` sync throw `new Error('port boom')`, `probePort` `async () => { throw new Error('port boom'); }`;
   - assert rejection is `SliceError` with code `SANDBOX_PROBE_FAILED`, message matching `/Loopback IP probe failed: ip boom/` or `/TCP port probe failed: port boom/`, details containing `error: 'ip boom'` / `'port boom'`, `sliceId`, and `ip` or `port` + `logicalPort`; registry remains empty and lock absent.
7. Add `test('allocateSandbox awaits async injected probes', async (t) => ...)` with `probeIp: async () => true`, `probePort: async () => true`; assert record has valid ip/portMap and lock absent.

- [ ] **Step 2: Run tests to verify the new tests fail**

Run: `npm test`
Expected: FAIL — `sandbox.mjs` does not export `probeWindowsPortFree` / `probeWslPortFree` / `createDefaultProbePort`; direct `allocateSandbox` callers currently receive sync records rather than awaited Promises.

- [ ] **Step 3: Implement async probes and async allocation wrapper in `scripts/slice/sandbox.mjs`**

1. Change imports: `import { spawn, spawnSync } from 'node:child_process';` and add `import net from 'node:net';`. Add constants:
   ```js
   const WINDOWS_PORT_PROBE_TIMEOUT_MS = 5000;
   const WSL_PORT_PROBE_TIMEOUT_MS = 10000;
   ```
2. Replace synchronous `probeWindowsPortFree` with:
   ```js
   export const probeWindowsPortFree = (port) =>
     new Promise((resolve) => {
       const server = net.createServer();
       let settled = false;
       const finish = (free) => {
         if (settled) return;
         settled = true;
         clearTimeout(timer);
         if (!server.listening) {
           resolve(free);
           return;
         }
         server.close(() => resolve(free));
       };
       const timer = setTimeout(() => finish(false), WINDOWS_PORT_PROBE_TIMEOUT_MS);
       server.once('error', () => finish(false));
       server.listen({ host: '127.0.0.1', port, exclusive: true }, () => finish(true));
     });
   ```
   It must not reference `process.execPath` or spawn anything.
3. Replace `probeWslPortFree` with exported async function `(port, wslDistro, options = {})`:
   - resolve `spawnFn = options.spawn ?? spawn`, `timeoutMs = options.timeoutMs ?? WSL_PORT_PROBE_TIMEOUT_MS`;
   - use the existing Python bind script and args (`-d <distro>` when truthy, then `-e`, `python3`, `-c`, script, `String(port)`);
   - return a Promise that resolves `true` only on child `'exit'` with code `0`; resolves `false` on `'error'` event, timeout (kill child best-effort), or synchronous spawn throw; clear the timeout on every settlement; guard against double resolution.
4. Export `createDefaultProbePort(wslDistro, deps = {})` returning an async probe:
   ```js
   const probeWindows = deps.probeWindows ?? probeWindowsPortFree;
   const probeWsl = deps.probeWsl ?? ((port) => probeWslPortFree(port, wslDistro, deps));
   return async (port) => {
     if (!(await probeWindows(port))) return false;
     return Boolean(await probeWsl(port));
   };
   ```
   `allocateSandbox` continues to call `createDefaultProbePort(wslDistro)`.
5. Make `callProbe` async:
   ```js
   const callProbe = async (probe, args, message, details) => {
     try {
       return Boolean(await probe(...args));
     } catch (err) {
       const error = err instanceof Error ? err.message : String(err);
       throw new SliceError(`${message}: ${error}`, {
         code: 'SANDBOX_PROBE_FAILED',
         details: { ...details, error },
       });
     }
   };
   ```
6. Make `selectIp` and `selectPort` async functions and `await callProbe(...)` in their loops; keep hash offsets, ranges, exhaustion messages/codes unchanged.
7. Keep all argument/config validation in `allocateSandbox` synchronous before returning the lock operation; change the lock body to an async callback and await `selectIp` / `selectPort`:
   ```js
   return withGlobalAllocationLock(stateHome, async () => {
     // existing read/duplicate/used/select/write logic,
     // with await selectIp(...) and await selectPort(...)
   });
   ```
   Record and registry shapes, `startedAt` behavior, duplicate error, and `releaseSandboxAllocation` stay unchanged.

- [ ] **Step 4: Run tests and contract check**

Run:
```bash
npm test
npm run check
```
Expected: `npm test` passes all tests (including lifecycle and derived-compose suites); `npm run check` prints `sowa check-contracts: ok (6 agents, 1 skill, workflow.md)`.

- [ ] **Step 5: Commit**

```bash
git add -- scripts/slice/sandbox.mjs tests/slice/sandbox.test.mjs
git commit -m "fix(slice): probe host ports asynchronously without node execPath"
```

---

### Task 3: Move allocation probes outside the global lock with conflict retry

**Files:**
- Modify: `scripts/slice/sandbox.mjs`
- Modify: `tests/slice/sandbox.test.mjs`

**Interfaces:**
- Consumes: Task 2 async `probeWindowsPortFree`, `probeWslPortFree`, `createDefaultProbePort`, `callProbe`, `selectIp`, `selectPort`; existing `withGlobalAllocationLock`, `readAllocations`, `writeAllocations`, `collectUsedIps`, `collectUsedPorts`.
- Produces: `allocateSandbox` keeps its exported signature and synchronous validation but now probes outside the global lock, commits with async lock acquisition, retries conflicts up to `5` attempts, and rejects with new `SANDBOX_ALLOCATION_CONFLICT` (`{sliceId, projectName, attempts: 5}`) on exhaustion.

- [ ] **Step 1: Update and add failing allocation concurrency tests**

In `tests/slice/sandbox.test.mjs`:

1. Rewrite the existing test at lines 79–151 (`allocateSandbox deterministically allocates loopback IP and free ports under the global lock`) to `allocateSandbox deterministically allocates loopback IP and free ports without holding the global lock during probes`:
   - in both `makeDeps` probe callbacks assert `fs.existsSync(expectedLockPath) === false`;
   - keep all record/registry/determinism/lock cleanup assertions and `await` calls.
2. Add `test('allocateSandbox retries from a fresh snapshot when coordinates change before commit', async (t) => ...)`:
   - inject async probes; in `probeIp` capture the first selected IP; in the first `probePort` call write an allocation for another slice key using that IP and the probed port via `writeAllocations(stateHome, ...)`, then return `true`;
   - assert the returned record has a different IP and port than the injected coordinates, registry contains both entries, and lock is absent.
3. Add `test('allocateSandbox rejects with SANDBOX_ALLOCATION_CONFLICT after five commit conflicts', async (t) => ...)`:
   - inject probes that on each selection capture the candidate IP in `probeIp` and write a unique other-slice allocation using that IP and the probed port in `probePort`, so every commit sees a conflict;
   - assert rejection is `SliceError` with code `SANDBOX_ALLOCATION_CONFLICT`, exact message `Unable to commit sandbox allocation for slice "<sliceId>" after 5 attempt(s); selected coordinates changed concurrently`, details `{sliceId, projectName, attempts: 5}`, registry has the 5 injected entries, and no lock remains.
4. Add `test('allocateSandbox commit rejects duplicate slice key after concurrent snapshot', async (t) => ...)`:
   - start allocation A for slice `slice-one` with a `probePort` that resolves a gate after being entered; once entered, allocate the same slice with `freeDeps()` (commits while A is waiting in probes); attach `assertSliceErrorAsync(first, /already exists/i, 'SANDBOX_ALLOCATION_EXISTS')` before releasing the gate, then release and await rejection; assert one registry entry and exact duplicate message/details.
5. Add `test('allocateSandbox reclaims a stale allocation lock from a dead process', async (t) => ...)`:
   - create `stateHome`, write `allocations.lock` with `{pid: 2147483647, createdAt: ...}`, call `await allocateSandbox(... freeDeps())`; assert record allocated, lock absent, and `.reclaim` absent.

- [ ] **Step 2: Run tests to verify the new tests fail**

Run: `npm test`
Expected: FAIL — probes still observe the lock present; no conflict retry; conflict exhaustion has no `SANDBOX_ALLOCATION_CONFLICT` behavior.

- [ ] **Step 3: Implement snapshot probes, atomic commit, and retry in `scripts/slice/sandbox.mjs`**

Add `const ALLOCATION_COMMIT_ATTEMPTS = 5;` and internal helpers to keep `allocateSandbox` readable:

1. Add helper `allocationExistsError({ sliceId, projectName })` returning the existing
   `SliceError('Sandbox allocation already exists for slice "<sliceId>"', { code: 'SANDBOX_ALLOCATION_EXISTS', details: { sliceId, projectName } })`.
2. Add async helper `selectAllocationCoordinates({ sliceId, allocations, ports, probeIp, probePort })`:
   - build `usedIps = collectUsedIps(allocations)` and `usedPorts = collectUsedPorts(allocations)`;
   - `const ip = await selectIp({ sliceId, usedIps, probeIp });`
   - for each sorted logical port, `const hostPort = await selectPort({ sliceId, logicalPort, usedPorts, probePort }); usedPorts.add(hostPort); portMap[String(logicalPort)] = hostPort;`
   - return `{ ip, portMap }`.
3. Change `allocateSandbox` after synchronous validation to return an async IIFE:
   - loop `for (let attempt = 1; attempt <= ALLOCATION_COMMIT_ATTEMPTS; attempt += 1)`:
     a. `const snapshot = readAllocations(stateHome);` `const snapshotAllocations = isPlainObject(snapshot.allocations) ? snapshot.allocations : {};`
     b. if `Object.prototype.hasOwnProperty.call(snapshotAllocations, key)` throw `allocationExistsError(...)`.
     c. `const { ip, portMap } = await selectAllocationCoordinates({ sliceId, allocations: snapshotAllocations, ports, probeIp, probePort });` (probes run with no lock held).
     d. commit with async lock path:
        ```js
        const committed = await withGlobalAllocationLock(
          stateHome,
          () => {
            const registry = readAllocations(stateHome);
            const allocations = isPlainObject(registry.allocations) ? registry.allocations : {};
            if (Object.prototype.hasOwnProperty.call(allocations, key)) {
              throw allocationExistsError({ sliceId, projectName });
            }
            const usedIps = collectUsedIps(allocations);
            const usedPorts = collectUsedPorts(allocations);
            const conflictsIp = usedIps.has(ip);
            const conflictsPort = Object.values(portMap).some((port) => usedPorts.has(port));
            if (conflictsIp || conflictsPort) return null;
            const startedAt = toIsoTimestamp(nowFn());
            const record = {
              schemaVersion: 1,
              sliceId,
              branch,
              projectName,
              ip,
              portMap,
              composeFile,
              ...(resolvedDerivedComposeFile === null ? {} : { derivedComposeFile: resolvedDerivedComposeFile }),
              stackStatus: 'starting',
              startedAt,
            };
            allocations[key] = {
              projectName,
              sliceId,
              branch,
              mainRoot: path.resolve(mainRoot),
              ip,
              ports: { ...portMap },
              createdAt: startedAt,
            };
            writeAllocations(stateHome, { ...registry, schemaVersion: 1, allocations });
            return record;
          },
          { async: true },
        );
        ```
     e. if `committed !== null` return `committed`; otherwise continue loop (fresh snapshot next iteration).
   - after loop throw
     ```js
     throw new SliceError(
       `Unable to commit sandbox allocation for slice "${sliceId}" after ${ALLOCATION_COMMIT_ATTEMPTS} attempt(s); selected coordinates changed concurrently`,
       {
         code: 'SANDBOX_ALLOCATION_CONFLICT',
         details: { sliceId, projectName, attempts: ALLOCATION_COMMIT_ATTEMPTS },
       },
     );
     ```
4. Keep `releaseSandboxAllocation` synchronous and unchanged (stale lock reclamation applies through `withGlobalAllocationLock`).
5. Ensure no probe runs while the allocation lock exists; the only lock work is registry re-read/conflict check/write. Preserve all record/registry fields and deterministic selection order.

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
git commit -m "fix(slice): commit sandbox allocation outside probe lock"
```
