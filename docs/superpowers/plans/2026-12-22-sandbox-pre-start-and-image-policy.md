# Sandbox Pre-Start Hook and Mutable Image Policy Implementation Plan (S2)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make slice start and resume-restart run a configured WSL pre-start hook in the slice worktree, recreate stale containers after a successful hook, fail/warn on mutable prebuilt images per D3, and surface policy warnings without persisting them.

**Architecture:** `scripts/config.mjs` adds strict `sandbox.pre_start` and `sandbox.allow_mutable_images` schema fields. `scripts/slice/compose.mjs` adds per-service image/build metadata, effective-compose analysis, and a pure image-policy evaluator. `scripts/slice/sandbox.mjs` runs policy -> hook (`wsl --cd ... sh -lc`) -> compose `down` -> `up -d` inside `startSandbox`. `scripts/slice/lifecycle.mjs` collects transient warnings and preserves existing failure/rollback semantics; CLI and plugin tools render warnings.

**Tech Stack:** Node.js >=20 ESM, zero runtime dependencies, `node:test`, `node:fs`, `node:child_process`, mocked `wsl`/`podman` spawns.

**Spec:** `docs/superpowers/specs/2026-12-22-sandbox-pre-start-and-image-policy-design.md`

**Stage framing:** `docs/superpowers/stages/2026-12-22-sandbox-lifecycle-integrity-framing.md`

## Global Constraints

- SOWA stays pure ESM JavaScript with zero runtime dependencies; Node.js `>=20` (`package.json` `engines.node`).
- Do not edit `AGENTS.md`, `package.json`, `.sowa/config.json`, or add dependencies/tools.
- Automated tests never invoke live WSL, Podman, portproxy, or the OpenCode host; all spawns are mocked.
- Hook command is `wsl [-d <distro>] --cd <worktreePath> -- env -u LOOPBACK_IP <managed env from buildManagedComposeEnv> sh -lc <preStart>`; no host shell, host env forwarding, rendered `sandbox.env`, compose `-p`/`-f`, or timeout.
- `startSandbox` validation order preserves existing codes: record -> config/hook flags -> deps -> worktreePath -> project/portMap -> effective compose path (`derivedComposeFile !== undefined` -> `composeFile !== undefined` -> config) -> analyzer/policy. Present-but-null/invalid record fields are `SANDBOX_INVALID_RECORD`; empty/NUL config compose path is `SANDBOX_INVALID_CONFIG`; analyzer path/file/parse errors keep `COMPOSE_*`.
- Policy entries are `{ service, image, kind, reason }` with `kind` in `latest`/`untagged`/`mutable-tag`/`unclassifiable` and reasons `latest tag`, `untagged image (implicit latest)`, `mutable tag`, `unclassifiable image expression`; `image` is metadata `image.value`; `hasBuild` is informational only.
- Digest pin is anchored `^[^@\s]+@(?:sha256:[0-9a-fA-F]{64}|sha512:[0-9a-fA-F]{128})$`; malformed `@`, empty tag, multiple colon, whitespace/control, `$`/`$$` are fail-closed `unclassifiable`; valid digest wins over tag.
- Existing rollback cleanup behavior is unchanged; no pre-mutation markers or rollback skip logic.
- Warnings are transient on successful lifecycle results only, never persisted in slice/sandbox records; failed operations return no warnings.
- Code comments must not cite specs, plans, docs, ADRs, or checklists. All modified files are UTF-8 without BOM, LF, final newline.
- Each task may modify only its listed files. Do not commit; the orchestrator commits only after `task-verifier PASS`.

## Review Focus

1. Policy fail-open edges: malformed/truncated digest, extra suffix after digest, empty tag, multiple colons, `$`/`$$`, dynamic/unsupported metadata, registry-port untagged refs, and `build:` + `:latest` must fail/classify exactly as D3 requires — pinned by Task 2 tests.
2. Validation precedence: invalid record/config/deps/worktreePath/projectName/portMap must keep their existing codes even when the compose would also violate image policy — pinned by Task 4 tests.
3. Hook ordering and failure details: hook runs only after accepted policy, non-zero/spawn failure never spawns `down`/`up`, bounded tail output is exact, and `down` failure prevents `up` — pinned by Task 3/4 tests.
4. Lifecycle failure/warning integration: hook/policy failure rolls back cleanly and resume persists `stopped` without portproxy sync; warnings attach only to successful results and never enter persisted state — pinned by Task 5 tests.
5. CLI/plugin rendering: `Warning: ...` goes to stderr/tool content without changing stdout, exit codes, or no-warning output — pinned by Task 6 tests.

## Verification Plan

- **Pipeline audit:** `skipped (unchanged since bc87ec4fd48c26b9c536ffba239aa567841aac3e)`. `AGENTS.md` already has separate Task-level and Slice-level checks; since the S1 audit base, `package.json`, workflow configs, `AGENTS.md` checks section, and `scripts/check-contracts.mjs` are unchanged. (`scripts/check-contracts.mjs` documentation tokens are updated inside Task 7 as S2's contract-guard deliverable; permanent commands stay unchanged.)
- **Slice base:** `ec22b1ec570137ff5e523e43188eaf96e735acc9` (current HEAD; parent of the Task 1 commit). Isolation is disabled (`.sowa/config.json` `worktree.enabled: false`, `sandbox.enabled: false`); the orchestrator commits directly on main after each `task-verifier PASS`.
- **Task-level / Slice-level:** permanent commands from `AGENTS.md` `## Checks` — `npm run check`, `npm test`. Run both for each task and at slice verification; slice verification additionally runs `git diff --check ec22b1ec570137ff5e523e43188eaf96e735acc9..HEAD` and the full permanent pipeline.
- **Not applicable:** permanent opt-outs from `AGENTS.md`: install (`none — zero runtime dependencies`), single test (`none — use npm test`), lint/format (`none`), typecheck (`none`), build (`none`), integration/E2E (`none`), CI (`none`).
- **Slice exceptions:** none.
- **Expected Not verified:** live WSL `sh -lc` hook execution and WSL env inheritance; real `podman compose down`/`up -d` same-tag recreation and volume preservation; live image pull/run behavior for external mutable tags; live portproxy sync; live OpenCode V2 host/plugin rendering. Report these as `Not verified`, never `PASS`.

---

### Task 1: Add strict sandbox hook and opt-in config keys

**Files:**
- Modify: `scripts/config.mjs`
- Modify: `tests/slice/config.test.mjs`
- Modify: `tests/compaction/config.test.mjs`
- Modify: `tests/slice/config-cli.test.mjs`

**Interfaces:**
- Consumes: existing `validateSowaConfigObject`, `loadSowaConfig`, `loadConfig`, `validateConfigObject`, `SowaConfigError`.
- Produces: normalized `config.sandbox.preStart` (`string|null`, default `null`) and `config.sandbox.allowMutableImages` (`boolean`, default `false`); raw keys `sandbox.pre_start` and `sandbox.allow_mutable_images` accepted by strict schema.

- [ ] **Step 1: Write failing config tests**

In `tests/slice/config.test.mjs`, update every exact normalized sandbox expectation (missing config, `validateConfigObject({})`, read config) to include `preStart: null` and `allowMutableImages: false`. Extend the read-config fixture with `pre_start: ' make build '` and `allow_mutable_images: true` and assert `preStart === ' make build '` (original spaces preserved) and `allowMutableImages === true`.

Add tests:
```js
test('validateConfigObject accepts null/valid pre_start and rejects invalid hook and opt-in values', () => {
  const base = { worktree: { enabled: true } };
  const valid = validateConfigObject({
    ...base,
    sandbox: { enabled: true, pre_start: 'make build', allow_mutable_images: true },
  });
  assert.equal(valid.sandbox.preStart, 'make build');
  assert.equal(valid.sandbox.allowMutableImages, true);
  const cleared = validateConfigObject({
    ...base,
    sandbox: { enabled: true, pre_start: null, allow_mutable_images: false },
  });
  assert.equal(cleared.sandbox.preStart, null);
  assert.equal(cleared.sandbox.allowMutableImages, false);

  for (const bad of ['', '   ', 123, true, [], {}, 'a\nb', 'a\rb', 'a\0b', 'a\u2028b', 'a\u2029b', 'a\u0007b']) {
    assertSliceError(
      () => validateConfigObject({ ...base, sandbox: { enabled: true, pre_start: bad } }),
      /sandbox\.pre_start/,
    );
  }
  for (const bad of ['true', 1, null, [], {}]) {
    assertSliceError(
      () => validateConfigObject({ ...base, sandbox: { enabled: true, allow_mutable_images: bad } }),
      /sandbox\.allow_mutable_images/,
    );
  }
});
```
Also add a test that a config file `{ "worktree": { "enabled": true }, "sandbox": { "enabled": true } }` loads with `preStart: null`, `allowMutableImages: false`.

In `tests/compaction/config.test.mjs`, add `preStart: null` and `allowMutableImages: false` to `expectedSandboxDefaults`.

In `tests/slice/config-cli.test.mjs`, include `pre_start: 'make build'` and `allow_mutable_images: false` in the valid config fixture, and add invalid cases for `sandbox.pre_start` newline and `sandbox.allow_mutable_images` string matching `/sandbox\.pre_start/` and `/sandbox\.allow_mutable_images/`.

- [ ] **Step 2: Run tests to verify failure**

Run: `npm test`
Expected: FAIL — actual sandbox defaults lack `preStart`/`allowMutableImages`; unknown key errors for new raw keys.

- [ ] **Step 3: Implement schema fields in `scripts/config.mjs`**

- Add a control-character regex matching U+0000–U+001F, U+007F, U+2028, U+2029 (a shared constant analogous to `SHELL_TIMEOUT_PATTERN_FORBIDDEN`).
- Add `preStart: null, allowMutableImages: false` to `DEFAULT_SANDBOX` and `defaultSandbox()`.
- In `validateSowaConfigObject`, add `'pre_start'` and `'allow_mutable_images'` to allowed `rawSandbox` keys.
- Read `preStart`: `undefined` or `null` -> `null`; otherwise require `typeof value === 'string'`, `value.trim().length > 0`, and no forbidden control character; on failure throw `SowaConfigError('Configuration field "sandbox.pre_start" must be a non-empty single-line string or null', { code: 'CONFIG_INVALID', details: { field: 'sandbox.pre_start' } })`; return original string unchanged.
- Read `allowMutableImages` with `readBoolean(rawSandbox.allow_mutable_images, false, 'sandbox.allow_mutable_images')`.
- Include `preStart` and `allowMutableImages` in returned `sandbox` object. No change is required in `scripts/slice/config.mjs`.

- [ ] **Step 4: Run tests and contract check**

Run:
```bash
npm test
npm run check
```
Expected: all tests pass; `sowa check-contracts: ok (6 agents, 1 skill, workflow.md)`.

---

### Task 2: Add compose image/build metadata and image policy evaluator

**Files:**
- Modify: `scripts/slice/compose.mjs`
- Modify: `tests/slice/compose.test.mjs`

**Interfaces:**
- Produces: `validateCompose`/`deriveCompose` results include `services: Array<{ name: string, image: null | { kind: 'literal'|'dynamic'|'unsupported', value: string }, hasBuild: boolean }>` in file order.
- Produces: `export function analyzeComposeServices({ root, composeFile } = {}) -> { services }`.
- Produces: `export function evaluateComposeImagePolicy({ services, hasPreStartHook, allowMutableImages } = {}) -> { warnings: PolicyEntry[], violations: PolicyEntry[] }` with `PolicyEntry = { service, image, kind, reason }`.

- [ ] **Step 1: Write failing compose metadata/policy tests**

In `tests/slice/compose.test.mjs`, extend imports with `analyzeComposeServices` and `evaluateComposeImagePolicy`. Add tests covering:

1. Metadata extraction with services:
   - plain literal `image: postgres:16` -> `{ kind: 'literal', value: 'postgres:16' }`;
   - quoted literal `image: "nginx:1.27"` -> `{ kind: 'literal', value: 'nginx:1.27' }`;
   - dynamic `image: "${APP_IMAGE}"` -> `{ kind: 'dynamic', value: '${APP_IMAGE}' }`;
   - escaped dynamic `image: app:$$TAG` -> `{ kind: 'dynamic', value: 'app:$$TAG' }`;
   - unsupported flow `image: { name: app }` -> `{ kind: 'unsupported', value: '{ name: app }' }`;
   - unsupported block `image: |\n      echo app` -> `{ kind: 'unsupported', value: '|' }`;
   - nested `image:\n      name: app` -> `{ kind: 'unsupported', value: '' }`;
   - no image key -> `image: null`;
   - `build: .`, `build: { context: . }`, and nested `build:\n      context: .` each -> `hasBuild: true`, with image metadata preserved when present.
   - `validateCompose` and `deriveCompose` both return exact `services` in file order.

2. Derived preservation: compose with `image: app:latest` and nested `build:` mapping; `deriveCompose` content contains the exact `image:` and `build:` lines unchanged; two calls return identical content and `services`; `requiresDerivation` behavior unchanged.

3. `analyzeComposeServices`:
   - original compose file -> `{ services: [...] }` only;
   - derived `.sowa-compose.generated.yml` inside nested dir -> succeeds and returns metadata;
   - missing file -> `COMPOSE_FILE_MISSING`;
   - invalid root `''` -> `COMPOSE_INVALID_ARGS`;
   - compose path `../x.yml` -> `COMPOSE_PATH_INVALID`;
   - structural error (e.g. anchors or tab indentation) keeps existing `COMPOSE_*` code.

4. Policy evaluator matrix (use inline metadata arrays):
```js
// helper entry
const svc = (name, image) => ({ name, image, hasBuild: false });

assert.deepEqual(
  evaluateComposeImagePolicy({ services: [svc('app', { kind: 'literal', value: 'app:latest' })], hasPreStartHook: true, allowMutableImages: false }),
  { warnings: [], violations: [] },
);
assert.deepEqual(
  evaluateComposeImagePolicy({ services: [svc('app', { kind: 'literal', value: 'app:latest' })], hasPreStartHook: false, allowMutableImages: false }),
  {
    warnings: [],
    violations: [{ service: 'app', image: 'app:latest', kind: 'latest', reason: 'latest tag' }],
  },
);
```
Cover all of:
- valid sha256 (64 hex, mixed case) and sha512 (128 hex) digest pins pass, including `app:latest@sha256:<64hex>`;
- malformed digest (`app@sha256:<63hex>`, `app@sha256:<64hex>junk`, `app:16@sha256:bad`) -> `unclassifiable`;
- untagged `app` and `registry:5000/app` -> `untagged` reason `untagged image (implicit latest)`;
- empty tag `app:`, multiple colon `app:1:2`, whitespace `' app:1'` -> `unclassifiable`;
- non-latest tags `postgres:16`, `registry:5000/app:1.2` -> `mutable-tag` warning reason `mutable tag`; with `allowMutableImages: true` still warning;
- dynamic/unsupported metadata -> `unclassifiable` violation; with `allowMutableImages: true` moves to `warnings`;
- no image service skipped; multiple services preserve file order; `image` equals metadata `value`; entries contain no extra fields.

- [ ] **Step 2: Run tests to verify failure**

Run: `npm test`
Expected: FAIL — missing exports/fields and policy assertions fail.

- [ ] **Step 3: Implement metadata and policy in `scripts/slice/compose.mjs`**

- In `parseServicesBlock`, include service name: `services.push({ name: mapping.key, ...parseServiceBody({ body, composeFile }) })`.
- In `parseServiceBody`, initialize `imageMetadata = null` and `hasBuild = false`; return them alongside `containerNames`/`portProperties`.
  - On key `image`: compute `rawValue = mapping.value.trim()`. If `nested.length > 0`, `rawValue === ''`, `^[\[{]` matches `rawValue`, or `BLOCK_SCALAR_INDICATOR.test(rawValue)` -> `{ kind: 'unsupported', value: rawValue }`. Else parse with `parseScalarLiteral`; invalid or parsed value `''` -> `{ kind: 'unsupported', value: rawValue }`; else `{ kind: parsed.value.includes('$') ? 'dynamic' : 'literal', value: parsed.value }`.
  - On key `build`: set `hasBuild = true` (also skip nested as existing loop already does; do not reject nested/flow values).
- Add `buildServiceMetadata(services)` mapping to `{ name, image, hasBuild }` (`image` is `imageMetadata`, null when absent).
- Extend `analyzeCompose({ root, composeFile, allowGenerated = false })`: compute `derivedRel`/`derivedAbs` via `deriveComposePath` only when `!allowGenerated`; when allowed set both to `null`; add `services: buildServiceMetadata(services)` to returned object. Keep existing `derivedRel`/`derivedAbs` for validate/derive paths where `allowGenerated` is false.
- Include `services: analysis.services` in `validateCompose` and `deriveCompose` returns; leave `buildDerivedContent` unchanged.
- Add `analyzeComposeServices({ root, composeFile } = {})`: validate root non-empty string else `SliceError('analyzeComposeServices requires a repository root path', { code: 'COMPOSE_INVALID_ARGS' })`; call `analyzeCompose({ root, composeFile, allowGenerated: true })`; return `{ services: analysis.services }`.
- Add exported `evaluateComposeImagePolicy` with exact rules:
  - if `!Array.isArray(services)` throw `SliceError('evaluateComposeImagePolicy requires a services array', { code: 'COMPOSE_INVALID_ARGS' })`;
  - if `hasPreStartHook` return empty arrays;
  - classification helper per spec:
    - non-literal metadata -> `unclassifiable`;
    - literal whitespace/control or empty -> `unclassifiable`;
    - contains `@`: anchored regex `^[^@\s]+@(?:sha256:[0-9a-fA-F]{64}|sha512:[0-9a-fA-F]{128})$`; match -> null (skip), mismatch -> `unclassifiable`;
    - no `@`: segment after last `/`; zero `:` -> `untagged`; >1 `:` -> `unclassifiable`; empty tag -> `unclassifiable`; tag `latest` -> `latest`; else `mutable-tag`;
  - entries use exact reason strings; push `mutable-tag` to `warnings`; push `latest`/`untagged`/`unclassifiable` to `warnings` when `allowMutableImages` is true, else to `violations`.

- [ ] **Step 4: Run tests and contract check**

Run:
```bash
npm test
npm run check
```
Expected: all tests pass; `sowa check-contracts: ok (6 agents, 1 skill, workflow.md)`.

---

### Task 3: Execute pre-start hook and recreate stack in `startSandbox`

**Files:**
- Modify: `scripts/slice/sandbox.mjs`
- Modify: `tests/slice/sandbox.test.mjs`

**Interfaces:**
- Consumes: `buildManagedComposeEnv`, `readWslDistro`, `normalizeDeps`, `executeCompose`.
- Produces: `startSandbox` accepts `preStart` from sandbox config (missing/undefined/null -> no hook) and supports top-level `onWarning` argument in later task; direct invalid `sandbox.preStart` throws `SANDBOX_INVALID_CONFIG`.
- Produces consumed by Task 4: hook command builder exact argv and `SANDBOX_PRE_START_FAILED` error contract.

- [ ] **Step 1: Write failing hook tests**

In `tests/slice/sandbox.test.mjs`, add a helper creating a temp worktree directory (with optional compose file) for future policy tests; reuse `makeTempDir(t, 'sowa-sandbox-wt-')` and write a valid compose file when needed. Add tests:

1. `startSandbox runs pre_start hook then compose down then up -d`:
   - config `makeConfig({ preStart: 'make build' })`; fake spawn records calls and returns `{ status: 0, stdout: '', stderr: '' }`;
   - call `startSandbox` with temp worktree path; result `stackStatus: 'running'`;
   - 3 spawn calls: first `command: 'wsl'`, exact args `['--cd', worktreePath, '--', 'env', '-u', 'LOOPBACK_IP', \`COMPOSE_PROJECT_NAME=${record.projectName}\`, 'SOWA_HOST_PORT_5432=55432', 'sh', '-lc', 'make build']`; second call args include compose `down` and NOT `-v`; third args include `up` then `-d`.
2. Same with `{ wslDistro: 'Ubuntu-22.04', preStart: 'make build' }`: hook args begin `['-d', 'Ubuntu-22.04', '--cd', worktreePath, '--', ...]`; compose calls also include `-d`.
3. `startSandbox fails on non-zero pre_start hook before compose mutation`: hook spawn returns `{ status: 2, stdout: '', stderr: 'build failed\n' }`; assert throws `SANDBOX_PRE_START_FAILED`, message matches `/Pre-start hook for slice "slice-one" failed/` and includes `build failed`, details `{ sliceId, projectName, command: 'wsl', args: [exact hook args], status: 2, output: 'build failed' }`; spawn calls length 1.
4. Bounded tail: hook returns status 1 stderr `'b'.repeat(2500)`; error `details.output` starts with `'...[truncated] '`, ends with `'b'.repeat(2000)`, and contains exactly the last 2000 `b`s; message includes same bounded output.
5. Stdout fallback: hook returns status 1 stdout `'  stdout detail \n'`, stderr `''`; output `'stdout detail'`.
6. Spawn failure cases: throw `new Error('spawn boom')`, return `{ error: new Error('boom'), status: null }`, return `null` — each throws `SANDBOX_PRE_START_FAILED` with details `{ sliceId, projectName, command, args, error }` (no `status`/`output`; invalid result error string `'invalid spawn result'`), no second spawn.
7. Down failure blocks up: hook returns status 0, down returns `{ status: 125, stdout: '', stderr: 'down failed' }`; throws `SANDBOX_START_FAILED` matching `/down failed/`, spawn calls length 2 (hook + down).
8. Direct invalid `preStart` (`''`, `'a\nb'`, `123`) throws `SANDBOX_INVALID_CONFIG`, zero spawn; missing `preStart` preserves existing one-call `up -d` behavior.

- [ ] **Step 2: Run tests to verify failure**

Run: `npm test`
Expected: FAIL — hook not executed; new tests fail; existing tests pass.

- [ ] **Step 3: Implement hook and sequencing in `scripts/slice/sandbox.mjs`**

- Add control-character regex and `readPreStart(sandbox)`: `undefined`/`null` -> `null`; string with non-empty trim and no forbidden control char -> original string; otherwise `SliceError('sandbox.preStart must be a non-empty single-line string or null', { code: 'SANDBOX_INVALID_CONFIG' })`.
- Add internal `buildHookArgs({ sandboxRecord, sandbox, worktreePath, preStart })` producing `['-d', distro]` when configured, then `'--cd', worktreePath, '--', 'env', '-u', 'LOOPBACK_IP'`, then `[...managed entries]` from `buildManagedComposeEnv({ projectName: sandboxRecord.projectName, portMap: sandboxRecord.portMap })`, then `'sh', '-lc', preStart`.
- Add internal `runPreStartHook({ sandboxRecord, command, args, spawnFn })`:
  - call `spawnFn(command, args, { encoding: 'utf8', windowsHide: true })` in try/catch;
  - throw `SliceError` code `SANDBOX_PRE_START_FAILED` with `sliceId = sandboxRecord.sliceId ?? ''`, `projectName = sandboxRecord.projectName`, `command`, `args`;
  - throw result: message `Pre-start hook for slice "${sliceId}" failed to run ${command}: ${message}`, details `{ sliceId, projectName, command, args, error: message }`;
  - null/non-object result: message `Pre-start hook for slice "${sliceId}" returned an invalid spawn result`, details with `error: 'invalid spawn result'`;
  - `result.error`: same failed-to-run message/details with error message from Error/String;
  - non-zero status (`result.status !== 0`): `output = (stderr || stdout || '').trim()`; if `output.length > 2000` set `output = \`...[truncated] ${output.slice(-2000)}\``; throw message `Pre-start hook for slice "${sliceId}" failed with exit code ${result.status}${output ? `: ${output}` : ''}`, details `{ sliceId, projectName, command, args, status: result.status, output }`.
- In `startSandbox({ sandboxRecord, config, worktreePath, deps } = {})`:
  - keep record non-object check (`SANDBOX_INVALID_ARGS`);
  - read `const sandbox = getSandboxConfig(config, 'startSandbox');` and `const preStart = readPreStart(sandbox);`
  - `const options = normalizeDeps(deps); const spawnFn = options.spawn ?? defaultSpawn;`
  - validate worktree path via `assertString(worktreePath, 'startSandbox requires a worktree path')` (`SANDBOX_INVALID_ARGS`);
  - call `buildManagedComposeEnv({ projectName: sandboxRecord.projectName, portMap: sandboxRecord.portMap })` before hook to validate project/port map.
  - If `preStart !== null`: run hook with `buildHookArgs`/`runPreStartHook`, then `executeCompose({ ... composeArgs: ['down'], context: \`Resetting sandbox stack for slice "${sandboxRecord.sliceId ?? ''}"\`, failureCode: 'SANDBOX_START_FAILED' })`.
  - Then existing `executeCompose({ ... composeArgs: ['up', '-d'], ... })`; return record with `stackStatus: 'running'`.

- [ ] **Step 4: Run tests and contract check**

Run:
```bash
npm test
npm run check
```
Expected: all tests pass; `sowa check-contracts: ok (6 agents, 1 skill, workflow.md)`.

---

### Task 4: Enforce image policy and warnings in `startSandbox`

**Files:**
- Modify: `scripts/slice/sandbox.mjs`
- Modify: `tests/slice/sandbox.test.mjs`

**Interfaces:**
- Consumes: `analyzeComposeServices`, `evaluateComposeImagePolicy` from Task 2; hook sequencing from Task 3; config fields from Task 1.
- Produces: `startSandbox({ sandboxRecord, config, worktreePath, deps, onWarning } = {})` validates `sandbox.allowMutableImages` (`boolean`, default `false`, invalid -> `SANDBOX_INVALID_CONFIG`), resolves effective compose via shared helper, throws `SANDBOX_IMAGE_POLICY_VIOLATION` or emits warning strings before hook/compose.

- [ ] **Step 1: Write failing policy tests and update existing start tests**

In `tests/slice/sandbox.test.mjs`:
- Create helper `makeWorktree(t, composeLines)` returning `{ worktreePath, composeFile }` with `docker-compose.yml`; default compose uses digest-pinned `image: postgres@sha256:${'a'.repeat(64)}`.
- Update all four existing `startSandbox` call sites (including the Task 3 hook tests) to use an existing temp worktree with a valid compose file; adjust expected `--cd` assertions to the temp path variable. For derived-path test create `infra/.sowa-compose.generated.yml` inside temp worktree with valid compose (`image: postgres@sha256:${'a'.repeat(64)}`).
- Add policy tests:
  1. `startSandbox rejects mutable latest/untagged images before any spawn`: cases for `app:latest`, `worker`, dynamic `"${APP_IMAGE}"`, unsupported `{ name: app }`, and `build: .` + `app:latest`; each throws `SANDBOX_IMAGE_POLICY_VIOLATION`, zero spawn, details deepEqual `{ sliceId: 'slice-one', projectName: record.projectName, composeFile: 'docker-compose.yml', violations: [{ service: 'app', image: <value>, kind: <kind>, reason: <reason> }] }`; message includes `sandbox.pre_start`, `sandbox.allow_mutable_images`, digest guidance, service name, and image; config `env: { DB_PASS: 'super-secret' }` secret not present in message or `JSON.stringify(err.details)`.
  2. `preStart exempts image policy and runs hook`: compose latest + config preStart `'make build'` + spawn status 0 queue: no violation, 3 calls (hook, down, up), no warnings callback calls.
  3. `digest pin passes without hook`: `app:latest@sha256:${'a'.repeat(64)}` and sha512 variant -> 1 spawn (up), no warnings.
  4. `other mutable tag warns and starts`: `postgres:16`, spawn status 0, `onWarning` collects one string containing `postgres:16`, `mutable tag`, `sandbox.pre_start`, digest; spawn up called once; returned record has no `warnings` property.
  5. `allowMutableImages downgrades fail-closed cases to warnings`: `app:latest` + `allowMutableImages: true`, onWarning collects warning containing `latest tag`; spawn up called; no violation.
  6. `console.warn fallback`: omit `onWarning` with `postgres:16`; capture console.warn (save/restore in `finally`/t.after); assert one call starting `Warning: ` containing service/image; start succeeds.
  7. `onWarning validation and validation precedence`: non-function `onWarning` -> `SANDBOX_INVALID_ARGS` zero spawn; invalid `derivedComposeFile: '../evil.yml'` or `derivedComposeFile: null` -> `SANDBOX_INVALID_RECORD` before policy; invalid projectName -> `SANDBOX_INVALID_PROJECT_NAME`; invalid portMap -> `SANDBOX_INVALID_PORT_MAP`; invalid worktreePath `''` -> `SANDBOX_INVALID_ARGS`; invalid direct `allowMutableImages: 'yes'` -> `SANDBOX_INVALID_CONFIG`; config composeFile `''` -> `SANDBOX_INVALID_CONFIG`; missing compose file -> `COMPOSE_FILE_MISSING`; compose syntax error -> existing `COMPOSE_UNSUPPORTED_SYNTAX`; all with zero spawn.
  8. `effective derived compose takes precedence`: original compose has digest-pinned image, record `derivedComposeFile` points to generated file with `app:latest` -> rejects `SANDBOX_IMAGE_POLICY_VIOLATION`; details `composeFile` is derived path.
  9. `missing new config fields behave as unset`: sandbox config object lacking `preStart`/`allowMutableImages` with `app:latest` rejects policy; with `postgres:16` warns and starts. Direct config compose path escaping (`'../x.yml'`) with a record that has no `composeFile` (config fallback) -> `SANDBOX_INVALID_CONFIG` before analyzer; record path escaping (`derivedComposeFile: '../evil.yml'`) -> `SANDBOX_INVALID_RECORD`.

- [ ] **Step 2: Run tests to verify failure**

Run: `npm test`
Expected: FAIL — `startSandbox` does not read/validate compose policy; new assertions fail; existing tests updated to temp files should pass currently or fail only new policy tests.

- [ ] **Step 3: Implement policy, effective compose resolver, and warnings in `scripts/slice/sandbox.mjs`**

- Add `readAllowMutableImages(sandbox)`: `undefined` -> `false`; boolean -> value; otherwise `SliceError('sandbox.allowMutableImages must be a boolean', { code: 'SANDBOX_INVALID_CONFIG' })`.
- Extract shared `resolveComposeFile({ sandboxRecord, sandbox }) -> { composeFile, source }` from `buildComposeCommand`:
  - if record non-null/non-undefined: require plain object else `SANDBOX_INVALID_RECORD`; if `derivedComposeFile !== undefined` validate via `assertRepoRelativePath` with code `SANDBOX_INVALID_RECORD`/field details and return `source: 'record'`; else if `composeFile !== undefined` same; else fallback `readComposeFile(sandbox)` and return `source: 'config'`. `null` field is present and fails `assertRepoRelativePath` with `SANDBOX_INVALID_RECORD`.
  - use `resolveComposeFile(...).composeFile` in `buildComposeCommand` (no argv/behavior change).
  - in `startSandbox`, when `source === 'config'`, additionally validate the fallback path with `assertRepoRelativePath(composeFile, { name: 'sandbox.composeFile', code: 'SANDBOX_INVALID_CONFIG', details: { field: 'composeFile' } })` before analyzer; record fields are already validated by the helper.
- Update `startSandbox` signature to accept optional `onWarning`.
- Validation order before analyze:
  ```js
  if (!isPlainObject(sandboxRecord)) throw SliceError('startSandbox requires a sandbox record', { code: 'SANDBOX_INVALID_ARGS' });
  const sandbox = getSandboxConfig(config, 'startSandbox');
  const preStart = readPreStart(sandbox);
  const allowMutableImages = readAllowMutableImages(sandbox);
  if (onWarning !== undefined && typeof onWarning !== 'function') {
    throw new SliceError('startSandbox onWarning must be a function', { code: 'SANDBOX_INVALID_ARGS' });
  }
  const options = normalizeDeps(deps);
  const spawnFn = options.spawn ?? defaultSpawn;
  assertString(worktreePath, 'startSandbox requires a worktree path');
  buildManagedComposeEnv({ projectName: sandboxRecord.projectName, portMap: sandboxRecord.portMap });
  const composeFile = resolveComposeFile({ sandboxRecord, sandbox });
  ```
- Analyze and evaluate:
  ```js
  const { services } = analyzeComposeServices({ root: worktreePath, composeFile });
  const policy = evaluateComposeImagePolicy({ services, hasPreStartHook: preStart !== null, allowMutableImages });
  ```
- If `policy.violations.length > 0` throw `SliceError` code `SANDBOX_IMAGE_POLICY_VIOLATION`:
  - `sliceId = sandboxRecord.sliceId ?? ''`;
  - message includes all violations with service + image + reason and remediation text naming `sandbox.pre_start`, digest pin, `sandbox.allow_mutable_images`;
  - details `{ sliceId, projectName: sandboxRecord.projectName, composeFile, violations: policy.violations }`;
  - no spawn occurs.
- Build warning strings for `policy.warnings` (one per entry): include sliceId, service, image, reason, and remediation referencing `sandbox.pre_start` or digest pin; never include env values. Emit each via `onWarning(warning)` when provided, else `console.warn(\`Warning: ${warning}\`)`; callback exceptions propagate. Preserve warning strings on returned record? No — return only `{ ...sandboxRecord, stackStatus: 'running' }`.
- Proceed with hook/down/up sequence from Task 3 after warnings are emitted.

- [ ] **Step 4: Run tests and contract check**

Run:
```bash
npm test
npm run check
```
Expected: all tests pass; `sowa check-contracts: ok (6 agents, 1 skill, workflow.md)`.

---

### Task 5: Collect transient lifecycle warnings and cover failure paths

**Files:**
- Modify: `scripts/slice/lifecycle.mjs`
- Modify: `tests/slice/lifecycle-start.test.mjs`
- Modify: `tests/slice/lifecycle-ops.test.mjs`

**Interfaces:**
- Consumes: `startSandbox` `onWarning` callback and new error codes from Task 3/4.
- Produces: `startSlice`/`resumeSlice` successful results shallow-copy with `warnings: string[]` only when non-empty; `startSandbox` receives `onWarning: (warning) => ctx.warnings.push(warning)` in both start and resume-restart paths; persisted slice/sandbox records unchanged.

- [ ] **Step 1: Write failing lifecycle tests**

In `tests/slice/lifecycle-start.test.mjs` add:
1. `startSlice returns transient sandbox warnings without persisting them`:
   - use `setupSandboxRepo(t, { composeText: STANDARD_COMPOSE })`, `writeDocs`, temp state home, `createFakeFakePortproxy`, and `createFakeSandboxRuntime` with `onStart: (args) => { args.onWarning('sandbox warning one'); return { ...args.sandboxRecord, stackStatus: 'running' }; }`;
   - call `startSlice`; assert result phase active, `result.warnings` deepEqual `['sandbox warning one']`; read persisted slice/sandbox records and assert neither has own property `warnings`.
2. `startSlice rolls back on pre-start hook or image policy failure`:
   - loop codes `['SANDBOX_PRE_START_FAILED', 'SANDBOX_IMAGE_POLICY_VIOLATION']`; setup fresh sandbox repo/docs/state/deps with fake runtime `onStart: (args) => { args.onWarning('transient'); throw new SliceError('fail', { code }); }`;
   - assert rejects with same code/message; verify worktree path removed, no slice/sandbox state records, `readAllocations(stateHome).allocations` empty for slice, portproxy was cleared (`clearPortproxyRules` call) and no active result returned. Follow existing start rollback fixtures/assertions.
   - assert `result` rejection has no `warnings` property (it is an error, not a record).

In `tests/slice/lifecycle-ops.test.mjs`:
- Extend `setupActiveSlice` params with `onStart` and pass it into `createFakeSandboxRuntime({ calls, events, onProbe, onStart })`.
- Add `resumeSlice returns transient warnings without persisting them`:
  - setup active slice, sandbox true, dead probe -> start called; `onStart` calls `args.onWarning('resume warning')` and returns running record;
  - before resume capture persisted sandbox/slice; call `resumeSlice`; assert result phase active, `result.warnings` deepEqual `['resume warning']`; assert persisted slice/sandbox lack `warnings`.
  - call live-probe resume test path with fake startSandbox forbidden: assert `resumed.warnings === undefined` (or `'warnings' in resumed === false`).
- Add `resumeSlice rejects hook/policy restart failures and persists stopped`:
  - loop codes `SANDBOX_PRE_START_FAILED`, `SANDBOX_IMAGE_POLICY_VIOLATION`; use existing pattern from `resumeSlice persists stopped status when restarting a dead stack throws a SliceError`; fake startSandbox throws `new SliceError('restart failed', { code })`; assert rejects same error/code/message; sandbox persisted `stackStatus: 'stopped'` preserving ip/portMap/projectName/derivedComposeFile; slice phase unchanged; no `syncPortproxy` call; no returned warnings.

- [ ] **Step 2: Run tests to verify failure**

Run: `npm test`
Expected: FAIL — fake `onStart` receives no callback/hook args; lifecycle results lack warnings; new assertions fail.

- [ ] **Step 3: Implement warning collection in `scripts/slice/lifecycle.mjs`**

- Add `warnings: []` to the object returned by `buildContext`.
- Add helper near `buildContext`:
  ```js
  const attachWarnings = (result, ctx) => {
    if (!isPlainObject(result) || !Array.isArray(ctx.warnings) || ctx.warnings.length === 0) {
      return result;
    }
    return { ...result, warnings: [...ctx.warnings] };
  };
  ```
- In `executeStart`, pass `onWarning: (warning) => ctx.warnings.push(warning)` to `ctx.sandbox.startSandbox`.
- In `ensureResumeStackLocked` `startAndWait`, pass the same `onWarning` callback to `ctx.sandbox.startSandbox`.
- In `startSlice`, store `const result = await executeStart(ctx, pre); return attachWarnings(result, ctx);` (leave error handling unchanged).
- In `resumeSlice`, wrap every successful return value from the lifecycle flow with `attachWarnings(await ..., ctx)` (all four success returns: CLI branch, confirmed-already branch, confirmed-after-move branch, pending-outcome branch). Ensure failed operations throw before wrapping and never attach warnings.
- Do not write warnings into slice/sandbox state; do not change rollback or failure behavior.

- [ ] **Step 4: Run tests and contract check**

Run:
```bash
npm test
npm run check
```
Expected: all tests pass; `sowa check-contracts: ok (6 agents, 1 skill, workflow.md)`.

---

### Task 6: Render warnings in CLI and plugin slice tools

**Files:**
- Modify: `scripts/slice.mjs`
- Modify: `index.js`
- Modify: `tests/slice/cli.test.mjs`
- Modify: `tests/slice/plugin-slice.test.mjs`

**Interfaces:**
- Consumes: successful lifecycle result optional `warnings: string[]` from Task 5.
- Produces: CLI start/resume writes `Warning: <text>\n` per warning to stderr; plugin `sowa_slice_start`/`sowa_slice_resume` content appends `Warning: <text>` lines; stdout/exit codes unchanged.

- [ ] **Step 1: Write failing CLI/plugin tests**

In `tests/slice/cli.test.mjs`:
- Add `slice start prints lifecycle warnings to stderr while keeping stdout unchanged`: `makeDispatchHarness` override `startSlice` returns `{ sliceId: 'alpha', phase: 'active', worktreePath: ..., branch: 'feat/alpha', warnings: ['service "app" uses mutable image "app:1.2" (mutable tag)'] }`; call CLI start; assert code 0, stdout still matches started/phase/worktree, stderr equals `Warning: service "app" uses mutable image "app:1.2" (mutable tag)\n`.
- Add resume case in lifecycle commands or dedicated test: `resumeSlice` returns `{ sliceId: 'alpha', phase: 'active', warnings: ['resume warning'] }`; assert stdout `/phase active/`, stderr `Warning: resume warning\n`.
- Ensure no-warning existing tests still assert `stderr === ''`.

In `tests/slice/plugin-slice.test.mjs`:
- Add test `slice start and resume tool content appends warning lines`: register slice tools with `deps.lifecycle.startSlice` returning `{ sliceId: 'canonical-demo', phase: 'active', warnings: ['warning one'] }` and `resumeSlice` returning `{ sliceId: 'demo-slice', phase: 'active', warnings: ['warning two'] }`; execute `sowa_slice_start` (with session context) and `sowa_slice_resume`; assert content includes `phase active`, ends/contains `Warning: warning one` / `Warning: warning two` lines; without warnings existing outputs unchanged.

- [ ] **Step 2: Run tests to verify failure**

Run: `npm test`
Expected: FAIL — CLI stderr empty; plugin content lacks warning lines.

- [ ] **Step 3: Implement warning rendering**

- In `scripts/slice.mjs`, add helper:
  ```js
  const writeResultWarnings = (writeErr, result) => {
    if (!isPlainObject(result) || !Array.isArray(result.warnings)) return;
    for (const warning of result.warnings) {
      writeErr(`Warning: ${String(warning)}\n`);
    }
  };
  ```
  Use `writeErr` from `runSliceAction` context (`const { options, env, writeOut, writeErr } = context;`). Pass it to `writeStartOutput` or call `writeResultWarnings` after writing start/resume output; keep `writeStartOutput`/`writeSliceResult` stdout formatting unchanged. For resume path call after `writeSliceResult` (all lifecycle actions can call it harmlessly; only results with warnings render).
- In `index.js` `formatSliceRecordResult`, after building existing lines (for non-deleted object result), append `Warning: ${String(warning)}` for each entry in `result.warnings` when array; return `lines.join('\n')`. Deleted/non-object branches remain unchanged.
- Do not alter tool schemas or stdout text.

- [ ] **Step 4: Run tests and contract check**

Run:
```bash
npm test
npm run check
```
Expected: all tests pass; `sowa check-contracts: ok (6 agents, 1 skill, workflow.md)`.

---

### Task 7: Document hook/image policy and update contract guards

**Files:**
- Modify: `skills/sowa-config/references/schema.md`
- Modify: `skills/sowa-config/SKILL.md`
- Modify: `skills/sowa-config/references/assessment.md`
- Modify: `README.md`
- Modify: `scripts/check-contracts.mjs`
- Modify: `tests/skills/contracts.test.mjs`

**Interfaces:**
- Consumes: implemented behavior/error codes/keys from Tasks 1–6.
- Produces: complete documented schema and contract tokens guarding new keys, policy semantics, and error codes.

- [ ] **Step 1: Add failing contract guard expectations**

In `scripts/check-contracts.mjs`:
- Add required tokens to `SKILL_REFERENCE_REQUIRED_TOKENS['references/schema.md']`:
  `'sandbox.pre_start'`, `'sandbox.allow_mutable_images'`, `'SANDBOX_PRE_START_FAILED'`, `'SANDBOX_IMAGE_POLICY_VIOLATION'`, `'sh -lc'`, `'effective compose'`, `'literal'`, `'dynamic'`, `'unsupported'`.
- Add required tokens to `SKILL_REFERENCE_REQUIRED_TOKENS['references/assessment.md']`:
  `'sandbox.pre_start'`, `'sandbox.allow_mutable_images'`, `'SANDBOX_IMAGE_POLICY_VIOLATION'`.
- Add `'sandbox.pre_start'` and `'sandbox.allow_mutable_images'` to `SKILL_REQUIRED_TOKENS` only if `SKILL.md` will include exact keys; add them to `SKILL.md` wording below.
- In `tests/skills/contracts.test.mjs`, add to the hardcoded README token list:
  `'sandbox.pre_start'`, `'sandbox.allow_mutable_images'`, `'SANDBOX_PRE_START_FAILED'`, `'SANDBOX_IMAGE_POLICY_VIOLATION'`.

Run `npm run check`; expected: FAIL until docs are updated with missing token errors.

- [ ] **Step 2: Update documentation**

`skills/sowa-config/references/schema.md`:
- Add table rows under `sandbox`:
  - `pre_start` string/null default `null`, constraints non-empty single-line string without NUL/CR/LF/C0/DEL/U+2028/U+2029; original string preserved; WSL hook command executed in slice worktree via `wsl [-d <distro>] --cd <worktreePath> -- env -u LOOPBACK_IP COMPOSE_PROJECT_NAME=... SOWA_HOST_PORT_*=... sh -lc <command>` with no timeout.
  - `allow_mutable_images` boolean default `false`.
- Add behavior section for pre-start hook: runs on `slice start` and resume-restart, under `sandbox` recorded config; after accepted image policy, before compose mutation; hook success runs `podman compose down` (no `-v`, volumes preserved) then `up -d`; non-zero/spawn failure throws `SANDBOX_PRE_START_FAILED` with bounded tail output (last 2000 chars with `...[truncated] ` prefix) and no compose `down`/`up`; hook config/output must never contain/print secrets (output returned without redaction, no host/rendered env forwarding). No timeout.
- Add image policy section with matrix and metadata:
  - analyzer reports per-service `image: null | { kind: 'literal'|'dynamic'|'unsupported', value }` and informational `hasBuild`; `hasBuild`/bare `build:` is not an executed build step because SOWA does not run `--build`;
  - effective compose is `derivedComposeFile` when present, else `composeFile` record/config; policy runs before hook/compose;
  - hook configured or valid anchored digest (`@sha256:<64hex>`/`@sha512:<128hex>`) exempts; `:latest`, untagged, dynamic/unsupported, malformed digest, empty tag, multiple colon are `SANDBOX_IMAGE_POLICY_VIOLATION` unless `allow_mutable_images: true` (downgrades to warnings); other mutable tags warn;
  - policy entries `{ service, image, kind, reason }`, kinds/reasons exact; no secret env values in errors/warnings;
  - warnings rendered as `Warning: ...` in CLI stderr and plugin tool content, transient in lifecycle result, never persisted; failed lifecycle operations do not return warnings;
  - unsupported `image:` metadata is policy violation (`SANDBOX_IMAGE_POLICY_VIOLATION`), not `COMPOSE_UNSUPPORTED_SYNTAX`; structural compose errors keep existing codes.
- Add `SANDBOX_PRE_START_FAILED` and `SANDBOX_IMAGE_POLICY_VIOLATION` to fail-closed errors; update validation scope text: `config validate` still checks only config schema/env templates, not compose image policy/hook execution.
- Update missing-config defaults paragraph to include `sandbox.pre_start: null`, `sandbox.allow_mutable_images: false`; full valid example adds `"pre_start": "make build"` and `"allow_mutable_images": false`.

`skills/sowa-config/SKILL.md`:
- Mention `sandbox.pre_start` and `sandbox.allow_mutable_images` in config scope/hard rules; state `config validate` does not check compose image policy or run hooks; never write secrets into `pre_start` command.

`skills/sowa-config/references/assessment.md`:
- Compose checklist: inspect `image:`/`build:` metadata; fail-closed categories (`:latest`/untagged/dynamic/unsupported/malformed digest) are repository-change gaps resolved by `sandbox.pre_start` or digest pinning; other mutable tags are warning-level recommendations, not full-enablement gaps; `sandbox.allow_mutable_images: true` is an explicit owner deviation, never full-enablement target. Mention error code `SANDBOX_IMAGE_POLICY_VIOLATION` and hook failure `SANDBOX_PRE_START_FAILED`.
- Validation scope text: image policy/hook execution is not checked by `config validate`; keep assessment findings separate.

`README.md`:
- WSL Podman sandbox bullet: mention `sandbox.pre_start` hook in slice worktree before compose start/resume-restart, image policy fail-closed/warnings, `down`/`up -d` recreation preserving volumes, effective compose analysis, preserved `image:`/`build:` lines, `sandbox.allow_mutable_images` opt-in.
- `config validate` paragraph: note it does not check compose image policy or execute hooks.
- Compose Derivation/fail-closed errors: add `SANDBOX_PRE_START_FAILED`, `SANDBOX_IMAGE_POLICY_VIOLATION`, and policy summary; keep existing documented tokens.
- Mention warning rendering to CLI stderr/plugin content and non-persistence.

- [ ] **Step 3: Run contract and full checks**

Run:
```bash
npm run check
npm test
```
Expected: `sowa check-contracts: ok (6 agents, 1 skill, workflow.md)`; all tests pass.

- [ ] **Step 4: Verify hygiene and report**

Run: `git diff --check`
Expected: exit 0, no output. Report changed files, executed commands/results, deviations, blockers; do not commit.

---

## Self-Review Notes

- Spec coverage: config keys/defaults (Task 1), compose metadata/analyzer/policy (Task 2), hook/recreate/errors (Task 3), policy/warnings integration (Task 4), lifecycle transient warnings/failure persistence/rollback (Task 5), CLI/plugin rendering (Task 6), docs/contract guards (Task 7).
- Failure codes and interfaces are consistent across tasks: `SANDBOX_PRE_START_FAILED`, `SANDBOX_IMAGE_POLICY_VIOLATION`, `SANDBOX_INVALID_CONFIG`; policy entries always `{ service, image, kind, reason }`; warnings always string arrays.
- Review Focus items each map to explicit task tests; rollback behavior stays unchanged as approved.
