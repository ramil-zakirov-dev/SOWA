# Slice Isolation Worktree + WSL Podman Compose Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add opt-in per-slice isolation to SOWA with durable git worktree lifecycle, WSL Podman Compose stacks, per-slice loopback addressing through an elevated portproxy helper, session-aware plugin tools/guard, and contract-tested CLI/agent integration.

**Architecture:** Pure ESM modules under `scripts/slice/` implement config/compose validation, durable git-common-dir state and locks, git worktree transactions, WSL Podman sandbox control, environment-injecting exec, portproxy helper protocol, and a checkpointed lifecycle state machine. A PowerShell helper installed once with highest privileges reconciles allowlisted `netsh portproxy` rules per owner. The OpenCode V2 plugin registers lifecycle tools and a session guard while a CLI reuses the same core; workflow rules and agent prompts consume the CLI.

**Tech Stack:** Node.js >=20 ESM, `node:test`, `node:crypto`, `node:child_process`, `node:fs`, Git, WSL Podman 4.9.3 (`podman-compose 1.0.6`), Windows PowerShell, `netsh`, OpenCode V2 plugin APIs (mocked in unit tests).

**Spec:** `docs/superpowers/specs/2026-12-20-slice-isolation-worktree-podman-design.md`

## Global Constraints

- SOWA stays pure ESM JavaScript with zero runtime dependencies; Node.js `>=20` (`package.json` `engines.node`).
- Isolation is opt-in through committed `.sowa/config.json`; missing/disabled config causes no worktree, git worktree, WSL, Podman, or `netsh` operation.
- All new files are UTF-8 without BOM, LF, final newline (`.gitattributes` `* text=auto eol=lf`).
- Code comments and identifiers must not cite specs, plans, docs, ADRs, or checklists; state only the runtime reason.
- Secrets never enter state or logs: store unrendered `sandbox.env` templates only; compose-dir `.env` scans log key names only, never values.
- Slice records and sandbox records have separate lifetimes: sandbox record exists exactly as long as its volumes do; deleting volumes deletes the sandbox record and releases allocation.
- Lock order everywhere: project/slice lock → global allocation lock → owner portproxy lock; release in reverse. Owner lock is acquired before writing desired state and held through result verification.
- `git status` gates use `--porcelain=v1 -z --untracked-files=all`; ignored files are allowed, staged/unstaged/untracked non-ignored paths are checked exactly.
- Lifecycle phase transitions and checkpoints are durable before/after side effects; worktree deletion requires confirmed session directory exit (main) when a session is bound.
- Automated tests never invoke real OpenCode sessions, real WSL/Podman stacks, elevated installers, or real `netsh` mutations; inject probes/spawn/session/fake task functions. PowerShell helper tests use a fake `netsh` script and temporary config/ledger paths.
- This repository has no `.sowa/config.json`; plan execution itself runs in the main checkout. Do not add isolation config to this repo in this slice.
- Slice file scope is exact; do not edit `AGENTS.md` or `package.json` scripts unless listed in a task in this plan (neither is).

## Review Focus

1. Compose base-dir `.env` with `export SOWA_HOST_PORT_5432=...` or comments must be detected/rejected without leaking values — covered in Task 1 tests.
2. `git status -z --untracked-files=all` parsing with spaces in doc paths and renamed/untracked files must classify dirty paths accurately — covered in Task 3 tests.
3. `podman-compose 1.0.6` project naming and env precedence: command must always pass `-p` and explicit managed env, reject `LOOPBACK_IP`, and never rely on inherited env or `.env` overlay — covered in Tasks 1, 4, 6 tests.
4. Concurrent project starts/syncs racing allocation or owner desired-state writes must respect project → global allocation → owner lock order and never erase another project's rules — covered in Tasks 2, 4, 6 tests.
5. Crash between merge and state write, or a session still located in the worktree during close/discard/rollback, must recover idempotently and never delete a worktree before directory confirmation — covered in Tasks 8, 9, 10, 12 tests.

## Verification Plan

- **Pipeline audit:** `READY (at 90e4594899c765dbc3915f7fdd8e0d4e8098bdfc)`.
- **Slice base:** `90e4594899c765dbc3915f7fdd8e0d4e8098bdfc` (pre-task HEAD; spec and plan remain untracked documents and are not task commits).
- **Task-level / Slice-level:** permanent commands come from `AGENTS.md` `## Checks` — `npm run check`, `npm test`. No slice-specific command subset: run both for each task and at slice verification; slice verification additionally runs `git diff --check 90e4594899c765dbc3915f7fdd8e0d4e8098bdfc..HEAD`.
- **Not applicable:** permanent opt-outs recorded in `AGENTS.md`: install (`none — zero runtime dependencies`), single test (`none — use npm test`), lint/format (`none`), typecheck (`none`), build (`none`), integration/E2E (`none`), CI (`none`).
- **Slice exceptions:** none.
- **Expected Not verified:** live elevated portproxy helper install/uninstall with UAC and SYSTEM scheduled-task trigger; live WSL Podman Compose stack/health/portproxy end-to-end; live OpenCode V2 host tool registration, `session.move`, and session guard behavior. Unit tests mock these boundaries; unavailable live prerequisites are reported `Not verified`, never `PASS`.

---

### Task 1: Config, canonical identity, env templates, and compose contract validation

**Files:**
- Create: `scripts/slice/errors.mjs`
- Create: `scripts/slice/config.mjs`
- Create: `scripts/slice/compose.mjs`
- Test: `tests/slice/config.test.mjs`
- Test: `tests/slice/compose.test.mjs`

**Interfaces:**
- Consumes: none.
- Produces: `SliceError` (`code`, `details` properties); `canonicalSliceId(input: string) -> string`; `repoHash(mainRoot: string) -> string` (8 lowercase hex); `composeProjectName(sliceId: string, mainRoot: string) -> string` (`sowa-${sliceId}-${repoHash}`); `loadConfig(mainRoot: string, opts?: {env?: NodeJS.ProcessEnv}) -> { filePresent: boolean, worktree: {enabled, copy}, sandbox: {enabled, runtime, wslDistro, composeFile, healthService, healthTimeout, env, teardown: {onVerifiedClosed, onFailed}} }`; `validateConfigObject(raw) -> Config`; `renderEnv(sandboxConfig, {ip, project, env}) -> Record<string,string>`; `validateCompose({root, composeFile}) -> { logicalPorts: number[], composeAbs: string, baseDir: string }`; `scanManagedDotEnv(baseDir) -> string[]` (throws `SliceError` naming forbidden keys).

- [ ] **Step 1: Write failing tests**
  - `tests/slice/config.test.mjs`: defaults for missing file (`filePresent:false`, disabled); camelCase normalized config; unknown-key rejection at every level; `sandbox.enabled` without `worktree.enabled` rejected; reserved `env` keys rejected; invalid teardown enum/runtime/healthTimeout rejected; missing `${VAR}` fails naming variable; `${VAR}` then `{ip}`/`{project}` rendering order; unknown `{TOKEN}` rejected; rendered values override inherited env; `canonicalSliceId` lowercases/trims/collapses dashes, truncates >48 chars via 39-char prefix + `-` + 8-hex sha256, same canonical form for default/custom inputs; `composeProjectName` uses repo hash and stays <=63 chars; config JSON parse errors become `SliceError`.
  - `tests/slice/compose.test.mjs`: accepts exact `${SOWA_HOST_PORT_5432:?message}`, returns sorted unique logical ports, zero tokens allowed; rejects bare/`:-`/`$$`/unbraced/malformed tokens, logical port `0`/`70000`, token on line with `/udp`, `LOOPBACK_IP` outside comments, `LOOPBACK_IP` inside comment allowed; rejects `extends:` and `include:` mapping keys; nested `composeFile` returns base dir of compose file; `scanManagedDotEnv` rejects `LOOPBACK_IP=`, `export COMPOSE_PROJECT_NAME=...`, `SOWA_HOST_PORT_5432=...` without including values in error, ignores comments and non-managed keys.
- [ ] **Step 2: Run `npm test`, verify the new tests fail.**
- [ ] **Step 3: Implement modules**
  - `errors.mjs`: `SliceError extends Error` with `name='SliceError'`, `code`, `details`.
  - `config.mjs`: strict JSON key whitelist; normalize defaults per spec; template token validation (reject any `{...}` not `{ip}`/`{project}`; distinguish from `${VAR}`); render expands `${VAR}` from options env first via replacement then `{ip}`/`{project}`; `canonicalSliceId` exact truncation+hash formula.
  - `compose.mjs`: lexical scanner that removes full-line and unquoted inline YAML comments; exact token regex `/^\$\{SOWA_HOST_PORT_([1-9][0-9]{0,4}):\?[^}\r\n]*\}$/` on `SOWA_HOST_PORT` occurrences; reject any residual `SOWA_HOST_PORT` token not matching; reject `LOOPBACK_IP`; reject line keys `/^\s*(extends|include)\s*:/`; reject logical ports outside `1..65535`; `scanManagedDotEnv` parses keys only (`^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=`), throws with key names only.
- [ ] **Step 4: Run `npm test` and `npm run check`; verify PASS.**
- [ ] **Step 5: Commit** — `git add scripts/slice/errors.mjs scripts/slice/config.mjs scripts/slice/compose.mjs tests/slice/config.test.mjs tests/slice/compose.test.mjs && git commit -m "feat(slice): config, identity, and compose contract validation"`.

### Task 2: Durable state, atomic IO, locks, and global allocation registry

**Files:**
- Create: `scripts/slice/state.mjs`
- Test: `tests/slice/state.test.mjs`

**Interfaces:**
- Consumes: `SliceError`; `getGitCommonDir(mainRoot)` from Task 3 is not yet available — this task defines `resolveStatePaths(mainRoot, {commonDir})` taking `commonDir` explicitly, and `defaultStateHome(env)`.
- Produces: `defaultStateHome(env?) -> string` (`env.SOWA_STATE_HOME` override; Windows `%LOCALAPPDATA%\SOWA`; otherwise `os.homedir()/.local/state/SOWA`); `resolveStatePaths(mainRoot, {commonDir}) -> {sowaDir, slicesDir, sandboxesDir, locksDir, logsDir, sliceFile(id), sandboxFile(id), docsBackupDir(id), sliceLockPath(id), globalLockPath}`; `writeJsonAtomic(file, value)`, `readJson(file, fallback?)`; `readSlice/writeSlice/deleteSlice/listSlices`; `readSandbox/writeSandbox/deleteSandbox/listSandboxes`; `acquireLock(lockPath, opts?) -> release()`; `withLock(lockPath, fn, opts?)`; `readAllocations(stateHome)`, `writeAllocations(stateHome, value)`, `withGlobalAllocationLock(stateHome, fn)`, `allocationFilePath(stateHome)`; `ownerLockPath(stateHome, ownerKey)`, `portproxyPaths(stateHome, ownerKey) -> {ownerFile, resultFile, ownerLock}`; `updateSlice(mainRoot, commonDir, id, fn)` (read-modify-write under slice lock).

- [ ] **Step 1: Write failing tests** in `tests/slice/state.test.mjs`: atomic write creates parent dirs and leaves no temp files; corrupt JSON handling for read JSON/slices/list ignores invalid; lock file creation contention throws after bounded attempts with lock path, idempotent release, release on function throw via `withLock`; `updateSlice` preserves concurrent sequential updates and fails on missing record; global allocation lock serializes two `withGlobalAllocationLock` operations (assert second observes first write); `defaultStateHome` honors override; owner/portproxy paths under stateHome; `ownerLockPath` distinct per ownerKey.
- [ ] **Step 2: Run `npm test`, verify failure.**
- [ ] **Step 3: Implement** `state.mjs`: JSON temp file in same dir + rename; lock via `fs.openSync(path, 'wx')` storing `{pid, createdAt}` and polling with async/sync retry options (`attempts=20`, `delayMs=50` default configurable); `readSlice/listSlices` ignore malformed files; state directory layout exactly as spec; path traversal validation for sliceId (`canonicalSliceId` format check before path build).
- [ ] **Step 4: Run `npm test` and `npm run check`; verify PASS.**
- [ ] **Step 5: Commit** — `git add scripts/slice/state.mjs tests/slice/state.test.mjs && git commit -m "feat(slice): durable state, locks, and allocation registry"`.

### Task 3: Git worktree, cleanliness, transfer, copy safety, and merge helpers

**Files:**
- Create: `scripts/slice/git.mjs`
- Test: `tests/slice/git.test.mjs`

**Interfaces:**
- Consumes: `SliceError`.
- Produces: `getGitCommonDir(root) -> string`; `resolveMainRoot(cwd) -> string`; `getHead(root) -> sha`; `getCurrentBranch(root) -> string`; `getDirty(root) -> Array<{status, path}>`; `isIgnored(root, relPath) -> boolean`; `isTrackedAtHead(root, relPath) -> boolean`; `createWorktree(mainRoot, sliceId) -> {worktreePath, branch}`; `removeWorktree(mainRoot, sliceId, {force?})`; `transferDocs({mainRoot, worktreePath, paths, backupDir})`; `restoreDocs({mainRoot, backupDir, paths})`; `deleteDocsBackup(backupDir)`; `commitDocs(worktreePath, paths, sliceId) -> sha`; `copyWorktreeFiles(mainRoot, worktreePath, copyPaths)`; `getBranchTip(root, branch) -> sha`; `isAncestor(root, ancestor, descendant) -> boolean`; `detectCompletedMerge({mainRoot, integrationBranch, integrationBaseSha, sliceBranch}) -> {state:'none'|'merged'|'diverged', tip?}`; `mergeFastForward({mainRoot, integrationBranch, sliceBranch, expectedBaseHead}) -> {sha}`.

- [ ] **Step 1: Write failing tests** in `tests/slice/git.test.mjs` using temporary git repos (set local `user.name`/`user.email`, deterministic branch `main`): `getDirty` parses NUL porcelain with untracked directory expansion (`--untracked-files=all`), paths with spaces, and ignores ignored `.worktrees/`; `isIgnored` true only when `.gitignore` committed; `isTrackedAtHead`; `resolveMainRoot` from subdir and linked worktree returns main root; `createWorktree` `.worktrees/<id>` branch `feat/<id>` idempotence/refusal when exists; `transferDocs` copies bytes to backup+worktree and deletes main originals, `restoreDocs` restores untracked and deletes backup, rejects path escape/tracked-at-HEAD; `commitDocs` commits only docs paths and returns new SHA; `copyWorktreeFiles` enforces four checks (missing, outside root, tracked at HEAD, not ignored in worktree) and copies valid file; `removeWorktree` removes worktree+branch idempotently; `detectCompletedMerge` none/merged(after ff)/diverged states; `mergeFastForward` succeeds only from expected base on integration branch and fails on divergence/dirty main.
- [ ] **Step 2: Run `npm test`, verify failure.**
- [ ] **Step 3: Implement** using `spawnSync`/`execFileSync` git commands with explicit `cwd`/`-C`; always wrap failures in `SliceError` with command context; `getDirty` parser handles rename entries (`R`/`C` consume second NUL path, keep destination); docs paths repo-relative posix validated (`path.resolve` stays inside root); backup dir created by caller or function; copy safety realpath checks before copy; `removeWorktree` runs `git worktree remove --force` only when forced, then `git branch -D`; merge detection as spec.
- [ ] **Step 4: Run `npm test` and `npm run check`; verify PASS.**
- [ ] **Step 5: Commit** — `git add scripts/slice/git.mjs tests/slice/git.test.mjs && git commit -m "feat(slice): git worktree transaction and merge helpers"`.

### Task 4: WSL Podman sandbox allocation and stack lifecycle

**Files:**
- Create: `scripts/slice/sandbox.mjs`
- Test: `tests/slice/sandbox.test.mjs`

**Interfaces:**
- Consumes: `SliceError`, `state.mjs` allocation/locks, `compose.mjs` logical ports.
- Produces: `allocateSandbox({mainRoot, sliceId, branch, config, logicalPorts, stateHome, deps?}) -> SandboxRecord`; `releaseSandboxAllocation({mainRoot, sliceId, stateHome})`; `buildManagedComposeEnv({projectName, portMap}) -> Record<string,string>`; `wslPath(winPath) -> string`; `buildComposeCommand({config, worktreePath, projectName, portMap, composeArgs}) -> {command, args}`; `startSandbox({sandboxRecord, config, worktreePath, deps?}) -> SandboxRecord`; `waitForHealth({sandboxRecord, config, worktreePath, deps?})`; `stopSandbox({sandboxRecord, config, worktreePath, mode:'volumes'|'containers', deps?})`.
- `SandboxRecord`: `{schemaVersion:1, sliceId, branch, projectName, ip, portMap: Record<string, number>, composeFile, stackStatus:'starting'|'running'|'stopped'|'destroyed', startedAt}`.
- `deps`: `{spawn?, probePort?, probeIp?, sleep?, now?, timeoutMs?}` where spawn returns `{status, stdout, stderr}`; defaults real `spawnSync`, dual Windows/WSL TCP probe.

- [ ] **Step 1: Write failing tests** in `tests/slice/sandbox.test.mjs`: allocation deterministic IP in `127.0.0.2..255`, skips IPs/ports in global registry, same slice reuses recorded allocation only when called with existing record (caller handles), two slice ids allocate distinct IPs/ports; probes injected free/full exhaustion throws; registry released on rollback; `buildManagedComposeEnv` includes `COMPOSE_PROJECT_NAME`, `SOWA_HOST_PORT_5432`, excludes/strips `LOOPBACK_IP`, keys match logical ports; `wslPath('C:\\repo\\wt') === '/mnt/c/repo/wt'` (case drive normalized), rejects relative/non-Windows path as appropriate; `buildComposeCommand` uses `wsl -d <distro>` only when configured, `--cd <worktreePath>`, explicit `env -u LOOPBACK_IP KEY=VALUE... podman compose -p <project> -f <composeFile> ...`; `startSandbox` non-zero compose throws with stderr, updates running status on success; `waitForHealth` polls until stdout contains `"healthy"`, times out with service/branch message, surfaces nonzero ps error; `stopSandbox` uses `down -v` only for volumes; `down` for containers.
- [ ] **Step 2: Run `npm test`, verify failure.**
- [ ] **Step 3: Implement** `sandbox.mjs`: allocation under `withGlobalAllocationLock` using state registry; deterministic start from sha256 sliceId; port allocation starts near hash-derived base and probes injected defaults (Windows net connect/bind and WSL `node`/PowerShell probe? implement default probes via `spawnSync` powershell/wsl calling node socket? Keep simple: Windows `net.createServer` bind 127.0.0.1; WSL `spawnSync('wsl', ... -e node? may not exist); use PowerShell `[System.Net.Sockets.TcpListener]` in WSL? Actually WSL has python3 likely not guaranteed; use `wsl -- bash -c` with `node`? Node may not be in WSL. Could probe WSL by running `wsl -- sh -c 'exec 3<>/dev/tcp/127.0.0.1/PORT'`? `/dev/tcp` only bash. Simpler bind on Windows 127.0.0.1 is enough to avoid portproxy relay conflict; WSL side collision caught by Podman compose up failing (fail closed). But spec says probe both; implement WSL probe via `wsl -e bash -lc` with python3 fallback? Plan can say default WSL probe uses `wsl -e bash -c "python3 -c 'import socket...'"`; this host has bash/python3. Tests inject. Fine.
- [ ] **Step 4: Run `npm test` and `npm run check`; verify PASS.**
- [ ] **Step 5: Commit** — `git add scripts/slice/sandbox.mjs tests/slice/sandbox.test.mjs && git commit -m "feat(slice): WSL Podman sandbox lifecycle"`.

### Task 5: Slice exec environment and Windows command runner

**Files:**
- Create: `scripts/slice/exec.mjs`
- Test: `tests/slice/exec.test.mjs`

**Interfaces:**
- Consumes: `renderEnv` from Task 1; `listSlices` from Task 2; `SliceError`.
- Produces: `resolveExecSlice({mainRoot, commonDir, sliceId, cwd}) -> {slice, sandbox}` (explicit id, or cwd inside exactly one recorded worktree; ambiguity/not found throws); `buildExecEnv({sandboxConfig, sandboxRecord, env}) -> Record<string,string>`; `runExecCommand({command, args, cwd, env, platform?, spawn?}) -> Promise<number>`; `resolveCommandForPlatform(command, {platform, env})` (returns `{file, argsPrefix}` so `.cmd`/`.bat` run via `cmd.exe /d /s /c` with quoting; `.exe`/raw direct).

- [ ] **Step 1: Write failing tests** in `tests/slice/exec.test.mjs`: `resolveExecSlice` explicit id; no id resolves cwd exactly in/subdir of one worktree; cwd main with multiple slices errors; no match errors; `buildExecEnv` renders template values, adds `LOOPBACK_IP`/`COMPOSE_PROJECT_NAME`, overrides inherited same-name vars, missing `${VAR}` errors; `runExecCommand` returns child exit code 7 from `node -e process.exit(7)`, passes env custom value and cwd; on Windows runs temp `.cmd` shim with exit code 5 and args preserved (skip only if platform !== win32); quoting test for arg with spaces; streams via injected spawn capturing stdio option.
- [ ] **Step 2: Run `npm test`, verify failure.**
- [ ] **Step 3: Implement** `exec.mjs`: path inside check using `path.relative` not starting `..`; command shim resolution via `PATHEXT` on Windows (`fs.existsSync` candidates) and `cmd.exe /d /s /c` invocation; deterministic quoting for args; spawn with `stdio: 'inherit'` and `shell:false`; return `code ?? 1`.
- [ ] **Step 4: Run `npm test` and `npm run check`; verify PASS.**
- [ ] **Step 5: Commit** — `git add scripts/slice/exec.mjs tests/slice/exec.test.mjs && git commit -m "feat(slice): env-injecting slice exec runner"`.

### Task 6: Portproxy protocol, owner desired state, and helper client

**Files:**
- Create: `scripts/slice/portproxy.mjs`
- Test: `tests/slice/portproxy.test.mjs`

**Interfaces:**
- Consumes: `SliceError`, state paths/locks (`portproxyPaths`, `withLock`).
- Produces: `HELPER_VERSION` (matches Task 7 helper version); `ownerKeyFor(mainRoot) -> string` (16 lowercase hex sha256 of canonical path); `validatePortproxyRules(rules) -> void` (throws `SliceError`); `syncPortproxy({mainRoot, rules, stateHome, env?, deps?}) -> {ownerKey, requestId, ok, appliedRules}`; `clearPortproxyRules({mainRoot, stateHome, env?, deps?})`; `isHelperInstalled({stateHome, env?, deps?}) -> {installed: boolean, versionMatches: boolean, reason?}`; `helperInstallHint() -> string`; `portproxyTaskName = 'SOWA-PortProxy-Sync'`.
- `deps`: `{runTask?, sleep?, now?, timeoutMs?, fs?}`; defaults use `schtasks.exe /Run /TN SOWA-PortProxy-Sync` and poll result file under `<stateHome>/portproxy/results/<ownerKey>.json`.
- Desired file schema: `{ownerKey, requestId, rules:[{listenAddress,listenPort,connectAddress,connectPort}]}`; result schema `{ownerKey, requestId, ok, error?, appliedRules?}`.

- [ ] **Step 1: Write failing tests** in `tests/slice/portproxy.test.mjs`: `validatePortproxyRules` accepts 127.0.0.2..255 TCP ports, rejects 127.0.0.1/out-of-range/connectAddress != 127.0.0.1/non-int/duplicates; owner key deterministic and distinct per project; `syncPortproxy` acquires owner lock before writing desired file and holds it while fake `runTask` runs (fake task asserts lock file exists), increments requestId, writes atomically, waits for matching result and ignores stale result requestId, times out with helper error, fails with clear hint when helper missing; `clearPortproxyRules` writes empty rules and preserves file; concurrent sync same owner serializes (second waits/fails bounded rather than interleaving write/requestId); two owners write separate files and one sync cannot remove other's rules; `isHelperInstalled` checks version file/task via injected deps; install hint mentions `portproxy install`.
- [ ] **Step 2: Run `npm test`, verify failure.**
- [ ] **Step 3: Implement** protocol and lock order; ensure values never include secrets; wait polling with timeout; stale results ignored; error messages actionable.
- [ ] **Step 4: Run `npm test` and `npm run check`; verify PASS.**
- [ ] **Step 5: Commit** — `git add scripts/slice/portproxy.mjs tests/slice/portproxy.test.mjs && git commit -m "feat(slice): portproxy owner protocol and sync client"`.

### Task 7: PowerShell helper, installer, and uninstaller

**Files:**
- Create: `scripts/portproxy/helper.ps1`
- Create: `scripts/portproxy/install.ps1`
- Create: `scripts/portproxy/uninstall.ps1`
- Create: `scripts/portproxy/version.json`
- Test: `tests/slice/portproxy-helper.test.mjs`

**Interfaces:**
- Consumes: desired/result/ledger JSON schemas and `HELPER_VERSION` from Task 6; config file at protected ProgramData `config.json` with `{desiredDir,resultDir,ledgerPath,version}` (installer creates with installing user's paths).
- Produces: `helper.ps1` parameters `-ConfigPath` (default `C:\ProgramData\SOWA\portproxy\config.json`) and `-NetshPath` (default `netsh.exe`), processes all `*.json` owner desired files, writes per-owner results, maintains ledger; `install.ps1` (admin-check, copies helper/version, writes config with current user `%LOCALAPPDATA%\SOWA\portproxy\owners|results`, registers `SOWA-PortProxy-Sync` task as SYSTEM highest with current user run permission); `uninstall.ps1` (admin-check, removes owned ledger rules via netsh, task, files; reports failures and keeps ledger on failure).

- [ ] **Step 1: Write failing tests** in `tests/slice/portproxy-helper.test.mjs` (guarded to run where `powershell.exe` exists; on non-Windows mark skipped but not part of target): `scripts/portproxy/version.json` matches `HELPER_VERSION` from Task 6; use temp dirs, fake `netsh.cmd` that logs args and serves stateful `show v4tov4`/`add`/`delete` operations via a state file; assert helper adds validated rules from multiple owner files, writes ledger write-ahead (fake netsh add fails mid-sync leaves ledger owning rule, next sync reconciles), removes only owned rules no longer desired, refuses foreign conflicting rule with error result, rejects malformed/out-of-range rules and duplicate listen endpoint across owners, writes per-owner result matching each requestId; installer/uninstaller scripts parse with PowerShell parser (`[System.Management.Automation.Language.Parser]::ParseFile`) without syntax errors and contain required task/name/paths; uninstaller failure path keeps ledger (can invoke helper function? structure scripts with reusable functions/ dot-source if needed).
- [ ] **Step 2: Run `npm test`, verify failure.**
- [ ] **Step 3: Implement** PowerShell scripts using strict validation mirroring JS, atomic temp+move writes, ledger write-ahead add / delete-then-forget remove, netsh `show v4tov4` parser, task registration with explicit principal; keep installer/uninstaller elevated-only via `#Requires -RunAsAdministrator` or explicit admin check; copy helper to ProgramData path, never execute from SOWA checkout.
- [ ] **Step 4: Run `npm test` and `npm run check`; verify PASS** (PowerShell helper tests exercise fake netsh in temp config; real elevated install remains manual/Not verified).
- [ ] **Step 5: Commit** — `git add scripts/portproxy/helper.ps1 scripts/portproxy/install.ps1 scripts/portproxy/uninstall.ps1 scripts/portproxy/version.json tests/slice/portproxy-helper.test.mjs && git commit -m "feat(portproxy): elevated helper, installer, and uninstaller"`.

### Task 8: Lifecycle `start`, rollback, and interrupted-start recovery

**Files:**
- Create: `scripts/slice/lifecycle.mjs`
- Test: `tests/slice/lifecycle-start.test.mjs`

**Interfaces:**
- Consumes: Tasks 1-7 modules; `session` adapter shape `{getDirectory(sessionId): Promise<string|null>, move(sessionId, directory): Promise<void>}`; optional `deps` overriding modules/`env`/`stateHome`/`now`/`session`.
- Produces (initial exports; later tasks extend same file): `startSlice({mainRoot, specPath, planPath, sliceId?, env?, stateHome?, sessionId?, session?, deps?}) -> Promise<SliceRecord>`; `recoverStartPhases({mainRoot, sliceId, session?, deps?}) -> Promise<SliceRecord|{deleted:true}>`; slice record fields as spec (`schemaVersion:1, sliceId, specPath, planPath, worktreePath, branch, integrationBranch, mainRoot, integrationBaseSha, sliceBaseSha, phase, pendingMove, sessionId, config, sandboxEnabled, mergedSha:null, cleanup:{}, createdAt, updatedAt`).
- `startSlice` phase flow: `starting` → (`awaiting_session_move` or `active`) / `rolling_back`; backup docs under `statePaths.docsBackupDir`; returns updated record.

- [ ] **Step 1: Write failing tests** in `tests/slice/lifecycle-start.test.mjs` using temp git repo and fake sandbox/portproxy/session deps plus real state/git/config modules (or injected stubs for sandbox subprocess): rejects disabled config, linked worktree, detached HEAD, dirty extra path listing all paths, tracked/clean spec/plan, untracked/dirty `compose_file`, unignored `.worktrees/<id>`, missing helper, existing state/branch, all with zero filesystem/stack mutation; success creates worktree/branch, transfers docs deleting main copies, main status empty, commits docs only on branch, records `integrationBaseSha` and `sliceBaseSha`, copies `worktree.copy`, starts sandbox and syncs portproxy, phase `active` without session or `awaiting_session_move` with session; copy failure rolls back completely; with session whose `getDirectory` reports worktree after move transitions active; when move not yet reflected persists `awaiting_session_move` with pendingMove; when `move` throws rolls back completely (restores docs untracked in main, removes worktree/branch, stops stack down -v, clears portproxy, deletes state/registry/backup) and rethrows; `recoverStartPhases` reconciles `starting` (rollback), `awaiting_session_move` confirmed worktree→active, mismatch→rollback with session returned main before worktree deletion, `rolling_back` resumes idempotently; rollback stops worktree deletion if session cannot be confirmed out (state remains rolling_back).
- [ ] **Step 2: Run `npm test`, verify failure.**
- [ ] **Step 3: Implement** preflight/setup/rollback with lock order project→global allocation→owner; core subprocess calls routed through deps with real defaults; persist phase checkpoints before each side effect; docs backup lifecycle; if session move requested and getDirectory confirms target, phase active; otherwise awaiting; CLI/no-session sets active.
- [ ] **Step 4: Run `npm test` and `npm run check`; verify PASS.**
- [ ] **Step 5: Commit** — `git add scripts/slice/lifecycle.mjs tests/slice/lifecycle-start.test.mjs && git commit -m "feat(slice): start transaction, rollback, and start recovery"`.

### Task 9: Lifecycle `close`, post-merge reconciliation, and teardown

**Files:**
- Modify: `scripts/slice/lifecycle.mjs`
- Test: `tests/slice/lifecycle-close.test.mjs`

**Interfaces:**
- Consumes: Task 8 exports and records; Tasks 1-7.
- Produces: `closeSlice({mainRoot, sliceId, env?, stateHome?, sessionId?, session?, deps?}) -> Promise<SliceRecord|{deleted:true}>`; `teardownSlice({mainRoot, sliceId, volumes?, env?, stateHome?, session?, deps?}) -> Promise<SliceRecord|{deleted:true}>`; `reconcileClosing({mainRoot, sliceId, session?, deps?}) -> Promise<SliceRecord|{deleted:true}>`; `handleSessionBoundary({mainRoot, sessionId, directory, env?, stateHome?, deps?}) -> Promise<{blocked?: string}>` handling start/close/pendingMove confirmations for phases covered so far (extended by Task 10).

- [ ] **Step 1: Write failing tests** in `tests/slice/lifecycle-close.test.mjs`: close rejects when worktree dirty, main dirty, main HEAD moved/branch changed, no commit beyond docs commit, sandbox unhealthy; on valid volumes close: fast-forward merge, state phases/checkpoints recorded, `down -v`, portproxy cleared, session moved to main confirmed before worktree/branch deletion, records/backup deleted; with session `move` accepted but `getDirectory` not yet main: stops in `closing_return_session`, worktree/branch/record still exist; subsequent close after directory main removes everything without re-merging; `containers` close runs `down`, clears portproxy, moves session main, transitions `closed_pending_teardown` keeping worktree/branch/sandbox/slice record; `none` close keeps stack/portproxy and transitions pending; teardown `--volumes` on pending removes all; teardown without volumes keeps volumes/worktree/records; crash simulation: main fast-forwarded but record still `active` => close detects completed merge and resumes cleanup without merging twice; cleanup failure after merge leaves phase/checkpoint and retry resumes; `handleSessionBoundary` confirms close return and finalizes cleanup only on main directory; mismatch never deletes worktree.
- [ ] **Step 2: Run `npm test`, verify failure.**
- [ ] **Step 3: Implement** close preconditions only from `active`; continuation consistency checks; fast-forward merge via git helper; persist `mergedSha`/phase/checkpoints around each side effect; teardown modes and pending teardown semantics; session return pendingMove; idempotent retries; `handleSessionBoundary` transitions.
- [ ] **Step 4: Run `npm test` and `npm run check`; verify PASS.**
- [ ] **Step 5: Commit** — `git add scripts/slice/lifecycle.mjs tests/slice/lifecycle-close.test.mjs && git commit -m "feat(slice): idempotent close, merge recovery, and teardown"`.

### Task 10: Lifecycle `abort`, `resume`, `discard`, full recovery, and status

**Files:**
- Modify: `scripts/slice/lifecycle.mjs`
- Test: `tests/slice/lifecycle-ops.test.mjs`

**Interfaces:**
- Consumes: Tasks 8-9 lifecycle; state/git/sandbox/portproxy.
- Produces: `abortSlice({mainRoot, sliceId, sessionId?, session?, deps?})`; `resumeSlice({mainRoot, sliceId, sessionId?, session?, deps?})`; `discardSlice({mainRoot, sliceId, force?, sessionId?, session?, deps?})`; `recoverSlice({mainRoot, sliceId, session?, deps?})`; `listStatus({mainRoot, sliceId?, deps?}) -> Array<StatusRow>`; `StatusRow` fields `{sliceId, phase, pendingMove, worktreePath, branch, integrationBaseSha, sliceBaseSha, sandbox: {ip, portMap, stackStatus}|null}`; extend `handleSessionBoundary` for resume/discard/rollback/aborted.

- [ ] **Step 1: Write failing tests** in `tests/slice/lifecycle-ops.test.mjs`: abort active with each `on_failed` mode: `volumes` removes sandbox/allocation/portproxy down -v keeps slice/worktree/branch phase `aborted`; `containers` keeps volumes/allocation stopped/portproxy cleared; `none` keeps running stack/portproxy; session return confirmed before any destructive cleanup; resume after volumes abort allocates fresh IP/ports, starts stack, confirms session move to worktree, transitions active; resume after containers abort reuses same allocation/ports; resume from different session updates `sessionId` and pendingMove only after confirmation; close refused on aborted; discard active/aborted dirty requires `--force`; discard success never merges, always down -v, clears portproxy, returns session main confirmed before removing worktree/branch/records; discard on `closed_pending_teardown`; destructive lifecycle operations on a slice with a live session binding refuse when called without a session adapter (CLI path); `recoverSlice` for each interrupted phase (`starting`, `awaiting`, `rolling_back`, `closing_*`, `discarding`, active with completed merge) with idempotence and no deletion before session confirmation; `listStatus` lists multiple live slices and detail fields; `handleSessionBoundary` blocks active mismatch with error while not auto-rollback; awaiting start mismatch auto-rolls back.
- [ ] **Step 2: Run `npm test`, verify failure.**
- [ ] **Step 3: Implement** remaining transitions with durable phases/checkpoints, session binding updates, discard force checks, resume allocation reuse/recreate, status projection, unified `handleSessionBoundary`.
- [ ] **Step 4: Run `npm test` and `npm run check`; verify PASS.**
- [ ] **Step 5: Commit** — `git add scripts/slice/lifecycle.mjs tests/slice/lifecycle-ops.test.mjs && git commit -m "feat(slice): abort, resume, discard, status, and full recovery"`.

### Task 11: SOWA slice CLI entrypoint

**Files:**
- Create: `scripts/slice.mjs`
- Test: `tests/slice/cli.test.mjs`

**Interfaces:**
- Consumes: all core modules and lifecycle exports.
- Produces: executable ESM CLI `node scripts/slice.mjs <group> <action> [options]`; commands: `slice start --spec <path> --plan <path> [--slice <id>]`, `slice status [--slice <id>]`, `slice resume --slice <id>`, `slice exec [--slice <id>] -- <command...>`, `slice close --slice <id>`, `slice abort --slice <id>`, `slice discard --slice <id> [--force]`, `slice recover --slice <id>`, `slice teardown --slice <id> [--volumes]`, `portproxy install|uninstall|status`. Human-readable output; `--json` supported for status/command results where structured output exists? Keep `--json` for `slice status` only. Exit code 0 success, 1 command error (`SliceError` message stderr), 2 usage error. `portproxy install|uninstall` spawn elevated PowerShell via `Start-Process -Verb RunAs` (stubbable `deps.spawnElevated` for tests).

- [ ] **Step 1: Write failing tests** in `tests/slice/cli.test.mjs`: usage errors for missing command/required `--slice`/unknown option exit 2; unknown slice id exit 1 with message; `slice exec -- node -e "process.exit(3)"` through real core on temp repo/sandbox? Use env-injected CLI deps? Simplify test CLI `exec` in a temp git repo with active slice state fixture + fake sandbox config templates no actual stack? `slice exec` only needs state/worktree files, no running stack; create fixture state via state module, temp worktree dir, run CLI child process, assert exit 3, env value visible, cwd worktree; test `slice status --json` outputs records; parse error stderr; portproxy install spawn elevation stub (export `main`/`runCli` for injection with mocked `spawnElevated`).
- [ ] **Step 2: Run `npm test`, verify failure.**
- [ ] **Step 3: Implement** argument parser without dependencies; resolve main root via git; pass real deps; `exec` uses `runExecCommand` and exits with child code; `portproxy` install/uninstall prints elevated command/spawns UAC when interactive; export `runCli(argv, deps?)` and `main(argv)` for tests.
- [ ] **Step 4: Run `npm test` and `npm run check`; verify PASS.**
- [ ] **Step 5: Commit** — `git add scripts/slice.mjs tests/slice/cli.test.mjs && git commit -m "feat(slice): CLI for lifecycle, exec, status, and portproxy"`.

### Task 12: OpenCode plugin tools, session guard, and CLI path injection

**Files:**
- Modify: `index.js`
- Create: `tests/slice/plugin-slice.test.mjs`
- Modify: `tests/plugin.test.mjs`

**Interfaces:**
- Consumes: lifecycle exports, state/git/CLI path resolution, existing `setup`, `loadAgents`, `loadWorkflowBootstrap`, `registerAgents`, `createBootstrapHook`.
- Produces: `resolveCliInvocation(sowaRoot?) -> string` (`node "<abs scripts/slice.mjs>"`); workflow/agent placeholder `{{SOWA_CLI}}` resolved at load; `registerSliceTools(ctx, {sowaRoot?, logger?, deps?}) -> {registered: string[], dispose?}` using `ctx.tool.transform` (`editor.add` definitions `sowa_slice_start`, `sowa_slice_resume`, `sowa_slice_close`, `sowa_slice_abort`, `sowa_slice_discard`, `sowa_slice_recover`, `sowa_slice_status`); `createSliceGuard({ctx, logger?, deps?}) -> async (event) => Promise<void>` that resolves project root/session id/directory and calls `handleSessionBoundary`, throwing on blocked; `createSessionController(ctx)` adapter `{getDirectory(sessionId), move(sessionId, directory)}` resolving V2 session result wrapper and `directory`. Existing `setup` registers slice tools + guard on `SESSION_HOOK_NAMES` alongside bootstrap; registration failures logged/isolated except guard blocking errors propagate when a slice is bound. Plugin tools call lifecycle helpers with the session controller and `context.sessionID`; tool results return text/JSON content, errors as actionable messages.

- [ ] **Step 1: Write failing tests** in `tests/slice/plugin-slice.test.mjs`: `resolveCliInvocation` contains absolute `scripts/slice.mjs`; `loadAgents`/`loadWorkflowBootstrap` replace `{{SOWA_CLI}}` using temporary fixture files containing the placeholder and leave no raw placeholder; mocked `ctx.tool.transform` captures 7 tool names/input schemas; each tool `execute` calls injected lifecycle dep with `mainRoot`, explicit `sliceId`, sessionId/dir; start tool returns canonical id; tool error returns/throws actionable message; `createSessionController` unwraps `{data: session}` and direct session, reads `directory`, calls `ctx.session.move`; guard: awaiting_session_move directory worktree confirms, mismatch rolls back; active mismatch throws blocking error; closing_return_session directory main lets close finish; pending resume clears only after confirmation; guard uses session lookup and fails closed on missing session. Update `tests/plugin.test.mjs` for added exported helpers/behavior while preserving existing assertions; context without `tool.transform` still registers agents/hooks (logs warn) as before.
- [ ] **Step 2: Run `npm test`, verify failure.**
- [ ] **Step 3: Implement** plugin integration in `index.js`: helper unwrapping session results (`result.data ?? result` with identity check), placeholder resolution, tool definitions with JSON input schemas (`spec`, `plan`, `sliceId`, `force` etc), guard registration; lifecycle deps default real; ensure tool execute receives `context.sessionID`; keep V1-shaped ctx silent ignore.
- [ ] **Step 4: Run `npm test` and `npm run check`; verify PASS.**
- [ ] **Step 5: Commit** — `git add index.js tests/slice/plugin-slice.test.mjs tests/plugin.test.mjs && git commit -m "feat(plugin): slice tools, session guard, and CLI injection"`.

### Task 13: Workflow rules, agent prompts, contract guard, README, and self-ignore

**Files:**
- Modify: `rules/workflow.md`
- Modify: `agents/plan-executor.md`
- Modify: `agents/task-verifier.md`
- Modify: `agents/slice-verifier.md`
- Modify: `scripts/check-contracts.mjs`
- Modify: `README.md`
- Modify: `.gitignore`
- Test: `tests/slice/contracts.test.mjs`

**Interfaces:**
- Consumes: Task 12 placeholders/tool names and lifecycle command names.
- Produces: conditional workflow isolation section referencing `sowa_slice_start`, `sowa_slice_close`, `sowa_slice_abort`, `sowa_slice_discard`, `sowa_slice_recover`, `slice exec`, dirty-tree stop rule, close-only-after-slice-verifier-PASS discipline, session-in-worktree work; agent prompt additions for `{{SOWA_CLI}}` wrapper and orchestrator-only commits/read-only verifiers; `check-contracts.mjs` required tokens validation for workflow and agents; README isolation/config summary; `.gitignore` includes `.worktrees/`.

- [ ] **Step 1: Write failing tests** in `tests/slice/contracts.test.mjs`: spawn `node scripts/check-contracts.mjs` expecting exit 0; read `rules/workflow.md` assert required tokens (`{{SOWA_CLI}}`, `sowa_slice_start`, `sowa_slice_close`, `sowa_slice_abort`, `sowa_slice_discard`, `sowa_slice_recover`, `slice exec`, dirty main warning, verifier PASS before close); agent prompts include `{{SOWA_CLI}}` and `slice exec` where required; `.gitignore` contains `.worktrees/`; README mentions `.sowa/config.json` opt-in and defaults off; check-contracts rejects a temporary copy missing one token (invoke exported validation function or run against temp root? export `validateWorkflowTokens`/`validateAgents` or test by spawning with missing? Export `checkContracts({root})` returning errors and use `main` guard so tests call with fixture temp root).
- [ ] **Step 2: Run `npm test`, verify failure.**
- [ ] **Step 3: Implement** workflow section and agent prompt updates (English, concise rules; no spec/doc references in code comments; placeholders only in prompts/rules), update `check-contracts.mjs` token requirements and export `checkContracts({root})` while keeping CLI behavior; README adds isolation config/CLI/helper summary; `.gitignore` adds `.worktrees/`.
- [ ] **Step 4: Run `npm test` and `npm run check`; verify PASS.**
- [ ] **Step 5: Commit** — `git add rules/workflow.md agents/plan-executor.md agents/task-verifier.md agents/slice-verifier.md scripts/check-contracts.mjs README.md .gitignore tests/slice/contracts.test.mjs && git commit -m "docs(slice): workflow, agent contracts, and README integration"`.
