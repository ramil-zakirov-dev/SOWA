# Slice Isolation Plugin V2 Conformance Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Bring SOWA's slice-isolation plugin tools, session adapter, and guard onto the live OpenCode V2.3.2 contract (`input` schema, direct `Tool.Result` tools, `session.location.directory`, `ctx.location.directory`) using one shared root/session resolver.

**Architecture:** Extract the existing V2 root/session helpers into `scripts/root.mjs` and keep `scripts/compaction/root.mjs` as a re-export. Delegate `createSessionController.getDirectory` to the shared V2 resolver, update slice tools to `options: { codemode: false }`, `input`, and `{ content }` results with session-location root resolution, and rewrite the slice guard root resolution to try deps injection, session location, `ctx.location.directory`, and `event.location.directory` with swallowed resolution errors and no `process.cwd()` fallback. Update slice plugin tests to V2 shapes and document the direct tool behavior in README.

**Tech Stack:** Node.js >=20 ESM, `node:test`, `node:fs`, `node:path`, OpenCode V2.3.2 plugin contracts (mocked in unit tests).

**Spec:** `docs/superpowers/specs/2026-12-21-slice-tools-v2-conformance-design.md`

## Global Constraints

- SOWA stays pure ESM JavaScript with zero runtime dependencies; Node.js `>=20` (`package.json` `engines.node`).
- Do not edit `AGENTS.md`, `package.json`, `.sowa/config.json`, `rules/workflow.md`, or `scripts/check-contracts.mjs` in this slice.
- Do not change slice lifecycle/state/CLI modules, sandbox/portproxy behavior, or compaction behavior/tests except the `scripts/compaction/root.mjs` re-export.
- All new and modified files are UTF-8 without BOM, LF, final newline (`.gitattributes` `* text=auto eol=lf`).
- Code comments and identifiers must not cite specs, plans, docs, ADRs, or checklists; state only the runtime reason.
- Spec and plan documents remain untracked documents; task commits include only the files listed in each task.
- Automated tests never invoke a live OpenCode host; inject mocks and temporary directories. Manual live smoke is performed by the orchestrator outside `npm test`.
- Keep all existing lifecycle, guard, CLI, compaction, and contract tests passing.
- Slice tools reject V1-shaped tool contexts/session records; conformance targets OpenCode V2.3.2.

## Review Focus

1. All seven slice tools expose `options: { codemode: false }` and `input` JSON Schema (no `inputSchema`) and return `Tool.Result` `{ content: string }` on every success path with no `output` field — covered in Task 3 tests.
2. Tool root precedence: `deps.projectRoot` then `deps.cwd` then session `location.directory` → `resolveRepositoryRoot`; `deps.mainRoot` string short-circuits `resolveToolMainRoot`; status works without a session only with injected root; no `process.cwd()` or `context.worktree`/`directory`/`cwd` use — covered in Task 3 tests.
3. Shared `resolveSessionDirectory` rejects envelope failures (`error`, `ok:false`, `response.ok:false`), missing methods, wrong identity, missing/non-existent `location.directory`, while compaction root tests pass through the re-export — covered in Task 1 and Task 2 tests.
4. Guard root precedence and fail-safety: deps injection, session location, `ctx.location.directory`, `event.location.directory`; all resolution errors swallowed to try next candidate, silent no-op when none; bound session directory read failures still block; no V1/process.cwd fallback — covered in Task 4 tests.
5. Existing slice lifecycle/guard assertions and README contract tokens remain green after adapting test mocks to V2 `location.directory` and `{ content }` result shapes — covered in Tasks 2–4 full `npm test`/`npm run check`.

## Verification Plan

- **Pipeline audit:** `skipped (unchanged since 90e4594899c765dbc3915f7fdd8e0d4e8098bdfc)`. `AGENTS.md` has Task-level/Slice-level sections; `git diff 90e4594899c765dbc3915f7fdd8e0d4e8098bdfc..HEAD --stat -- package.json AGENTS.md .gitattributes` is empty and the checks section was not edited.
- **Slice base:** `234dd292bbddefd0fd55999733fcd66461e487de` (current HEAD; parent of the Task 1 commit).
- **Task-level / Slice-level:** permanent commands from `AGENTS.md` `## Checks` — `npm run check`, `npm test`. Run both for each task and at slice verification; slice verification additionally runs `git diff --check <slice-base>..HEAD`.
- **Not applicable:** permanent opt-outs from `AGENTS.md`: install (`none — zero runtime dependencies`), single test (`none — use npm test`), lint/format (`none`), typecheck (`none`), build (`none`), integration/E2E (`none`), CI (`none`).
- **Slice exceptions:** none.
- **Expected Not verified:** full live OpenCode V2 host slice lifecycle (session move, bound-session guard transitions) is manual verification and not covered by automated tests; after tasks the orchestrator performs a manual live smoke calling `sowa_slice_status` directly on the running host and records the result, while bound-session live move/guard remains `Not verified`.

---

### Task 1: Shared V2 root resolver with envelope failure handling

**Files:**
- Create: `scripts/root.mjs`
- Modify: `scripts/compaction/root.mjs`
- Modify: `tests/compaction/root.test.mjs`

**Interfaces:**
- Consumes: current implementations in `scripts/compaction/root.mjs` (`resolveRepositoryRoot(startDir)`, `resolveSessionDirectory(ctx, sessionID)`, `resolveEventDirectory(event)`).
- Produces: `scripts/root.mjs` exporting the same three functions, with `resolveSessionDirectory` additionally rejecting envelope failure results before `{ data }` unwrapping: `response.error != null`, `response.ok === false`, and `response.response && response.response.ok === false`, each with `Error("Session lookup for \"<id>\" failed: <detail>")` using existing `describeError`. `scripts/compaction/root.mjs` re-exports all three from `../root.mjs`.

- [ ] **Step 1: Write failing tests** in `tests/compaction/root.test.mjs` (keep all existing assertions):
  - extend `resolveSessionDirectory rejects lookup failures and malformed responses` (or add a new test) with a ctx whose `get` returns `{ response: { ok: false, error: 'not ok' } }` → rejects `/failed|not ok/i`; another returning `{ ok: false, error: 'denied' }` → rejects `/failed|denied/i`; another returning `{ data: { id: 'ses_1', location: { directory: root } }, ok: false }` → rejects `/failed/i` (envelope failure must win over valid data); a valid wrapped/direct case still succeeds.
- [ ] **Step 2: Run `npm test`, verify the new tests fail.**
- [ ] **Step 3: Implement** by moving the existing `scripts/compaction/root.mjs` implementation to `scripts/root.mjs` (unchanged behavior) and adding the three envelope-failure checks in `resolveSessionDirectory` after response object validation and before `const session = 'data' in response ? response.data : response;`. Replace `scripts/compaction/root.mjs` with a re-export from `../root.mjs`. Do not change compaction policy/controller code.
- [ ] **Step 4: Run `npm test` and `npm run check`; verify PASS** including all existing compaction root tests unchanged.
- [ ] **Step 5: Commit** — `git add scripts/root.mjs scripts/compaction/root.mjs tests/compaction/root.test.mjs && git commit -m "feat(slice): share V2 root resolver with envelope failure handling"`.

### Task 2: V2 session location in slice session controller

**Files:**
- Modify: `index.js`
- Modify: `tests/slice/plugin-slice.test.mjs`

**Interfaces:**
- Consumes: shared `resolveSessionDirectory(ctx, sessionId)` from `./scripts/root.mjs` (Task 1).
- Produces: `createSessionController(ctx).getDirectory(sessionId)` returns `resolveSessionDirectory(ctx, sessionId)` (shared V2 behavior: `session.location.directory`, direct/`{data}` unwrap, identity check when present, envelope failures, existing-directory validation, missing method error `Session lookup requires ctx.session.get`); `capabilities` and `move` semantics unchanged (`move` still sends `{ sessionID, directory }`).

- [ ] **Step 1: Write failing test updates** in `tests/slice/plugin-slice.test.mjs`:
  - update `createSessionController unwraps wrapped and direct session results and moves sessions` to use real temporary directories (`makeTempDir`) and V2 session records `{ data: { id, location: { directory: dirA } } }` / `{ id, location: { directory: dirB } }`; keep wrong-identity, error-field, move, and move-error/move-response-not-ok assertions; add response-envelope failure cases (`{ response: { ok: false, error: 'not ok' } }`, `{ ok: false }`), missing `location`/top-level-`directory` rejection, non-existent directory rejection, and update missing-method expectations to match `Session lookup requires ctx.session.get` (`/session\.get.*require|require.*session\.get/i`) while keeping `move` unavailable assertion (`/session\.move.*unavailable/i`).
  - update `createPluginSession` helper and inline session mocks used by guard/controller tests that depend on `createSessionController` (e.g., `createSliceGuard delegates bound sessions...` returning `{ data: { id, location: { directory: <existing temp dir> } } }`) so they match V2 `location.directory` and existing directories; keep assertions meaningful.
- [ ] **Step 2: Run `npm test`, verify the updated tests fail.**
- [ ] **Step 3: Implement** `createSessionController.getDirectory` as a delegation to `resolveSessionDirectory` (import from `./scripts/root.mjs`); leave `capabilities` and `move` logic unchanged; remove now-unused lookup constants/checks in `createSessionController` while keeping `SESSION_MOVE_UNAVAILABLE`. Update test helper shapes to V2 `location.directory`.
- [ ] **Step 4: Run `npm test` and `npm run check`; verify PASS** (including all guard tests with updated mocks).
- [ ] **Step 5: Commit** — `git add index.js tests/slice/plugin-slice.test.mjs && git commit -m "fix(slice): read V2 session location in slice session controller"`.

### Task 3: Slice tools V2 contract and session-based root resolution

**Files:**
- Modify: `index.js`
- Modify: `tests/slice/plugin-slice.test.mjs`
- Modify: `README.md`

**Interfaces:**
- Consumes: `resolveRepositoryRoot`, `resolveSessionDirectory` from `./scripts/root.mjs` (Task 1); V2 `createSessionController` (Task 2); existing `readToolSessionId`, `requireToolSessionId`, `validateMainRootValue`, `wrapSliceToolError`, `formatSliceRecordResult`, `gitModule.resolveMainRoot`.
- Produces in `index.js`:
  - `resolveToolProjectRoot(ctx, context, deps, toolName) -> Promise<string>`: returns `path.resolve(deps.projectRoot)` for non-empty string `deps.projectRoot`, else `path.resolve(deps.cwd)` for non-empty string `deps.cwd`, else requires a session id via `readToolSessionId(context)` (otherwise throws `Error(`${toolName} requires a session context or a configured project root to resolve the repository root`)`), then returns `resolveRepositoryRoot(await resolveSessionDirectory(ctx, sessionId))`.
  - `resolveToolMainRoot(ctx, context, deps, toolName, projectRoot?) -> Promise<string>`: returns `path.resolve(deps.mainRoot)` immediately when `deps.mainRoot` is a non-empty string; otherwise uses provided `projectRoot` or awaits `resolveToolProjectRoot(...)`, then resolves via `deps.mainRoot(projectRoot)` (function), `deps.resolveMainRoot(projectRoot)` (function), or `gitModule.resolveMainRoot(projectRoot)`, validated with `validateMainRootValue`.
  - Seven slice tool definitions gain `options: { codemode: false }`, rename `inputSchema` to `input`, and every successful `execute` returns `{ content: <string> }` (status returns `{ content: JSON.stringify(...) }`).
  - `sowa_slice_start` resolves `projectRoot` then `mainRoot`, passes `mainRoot` and `inputRoot: projectRoot`; action/discard tools resolve `mainRoot`; status calls `resolveToolMainRoot` without requiring a session id.
  - README slice-isolation plugin tools paragraph states slice tools are direct tools (`options: { codemode: false }`) returning text/JSON content in `Tool.Result`.

- [ ] **Step 1: Write failing test updates** in `tests/slice/plugin-slice.test.mjs`:
  - registration test: assert each definition has `options` deep-equal `{ codemode: false }`, `'inputSchema' in def === false`, `def.input.type === 'object'` with the existing property/required/`additionalProperties` assertions moved from `inputSchema` to `input`.
  - all tool execute tests unwrap `result.content`: add assertions that result is a non-array object with string `content` and `'output' in result === false`; parse/match content as before (start text, action text, discard text, status JSON, errors still reject).
  - forwarding test: create a real temporary root (`makeTempDir`), session mock returns `{ data: { id: request.sessionID, location: { directory: repoRoot } } }`; pass V1-looking `worktree`/`directory` fields in tool context and assert they are ignored (root/lifecycle args use resolved V2 root); assert `startCall.args.inputRoot === repoRoot`; session adapter `getDirectory` returns `location.directory` (`repoRoot`).
  - replace the `deps.resolveMainRoot using tool context root` test with V2 cases: (a) session location in a subdirectory of a temp repo containing a `.git` directory → `deps.resolveMainRoot` receives the repo root; (b) session location inside a temp dir containing a `.git` file (worktree-like) → receives that worktree root; (c) `deps.projectRoot` wins over `deps.cwd` and session lookup, and `deps.cwd` wins over session lookup, exercising `sowa_slice_status` with context `{}` so no session is required; (d) `deps.mainRoot` string short-circuits without requiring session resolution (status with context `{}` succeeds); (e) `sowa_slice_status` with context `{}` and no injected root rejects with `/requires a session context or a configured project root/i`.
- [ ] **Step 2: Run `npm test`, verify the new/updated tests fail.**
- [ ] **Step 3: Implement** in `index.js`:
  - import `resolveRepositoryRoot` and `resolveSessionDirectory` from `./scripts/root.mjs`; remove the old `./scripts/compaction/root.mjs` import.
  - Replace `resolveToolProjectRoot`/`resolveToolMainRoot` with the async V2 helpers above; remove `context.worktree`/`context.directory`/`context.cwd` and `process.cwd()` fallback. Update `sowa_slice_start`, `createSliceActionToolDefinition`, `createDiscardToolDefinition`, and `createStatusToolDefinition` call sites and `inputRoot` wiring.
  - Convert all seven definitions to `options: { codemode: false }`, `input: <schema>`, and `{ content }` success results.
  - Update `README.md` slice isolation plugin tools paragraph minimally.
- [ ] **Step 4: Run `npm test` and `npm run check`; verify PASS.**
- [ ] **Step 5: Commit** — `git add index.js tests/slice/plugin-slice.test.mjs README.md && git commit -m "fix(slice): align slice tools with OpenCode V2 tool contract"`.

### Task 4: Guard root resolution from V2 locations and session lookup

**Files:**
- Modify: `index.js`
- Modify: `tests/slice/plugin-slice.test.mjs`

**Interfaces:**
- Consumes: shared `resolveRepositoryRoot`, `resolveSessionDirectory` (Task 1); `readGuardSessionId`, `createGuardSessionAdapter`, `isSessionBoundToSlice`, `validateMainRootValue`, `gitModule.resolveMainRoot`; existing `createSliceGuard` call site.
- Produces: `resolveGuardMainRoot(ctx, event, deps) -> Promise<string|null>` with precedence: (1) non-empty string `deps.mainRoot` → `path.resolve(deps.mainRoot)`; (2) candidate project roots in order: raw `deps.projectRoot`, raw `deps.cwd`, session checkout root (`resolveSessionDirectory(ctx, sessionId)` → `resolveRepositoryRoot`, when session id from `readGuardSessionId(event)` is present), `resolveRepositoryRoot(ctx.location.directory)`, `resolveRepositoryRoot(event.location.directory)`; (3) for each candidate try `deps.mainRoot(candidate)` function, `deps.resolveMainRoot(candidate)` function, else `gitModule.resolveMainRoot(candidate)`, validate with `validateMainRootValue`; catch every candidate/resolver error and try next; (4) return `null` when none resolve. No `process.cwd()` and no V1 `ctx.worktree`/`ctx.directory`/`event.directory` fallback. `createSliceGuard` remains unchanged except using this root resolution.

- [ ] **Step 1: Write failing tests** in `tests/slice/plugin-slice.test.mjs`:
  - guard resolves main root from session location before `ctx.location.directory`: ctx.session.get returns V2 `location.directory` in temp dir A (with `.git` dir or plain dir), ctx.location.directory temp dir B, deps.resolveMainRoot spy records candidate and returns a temp main path; `isSessionBound` true, boundary stub receives resolved main root; assert spy received A (resolved checkout root).
  - guard falls back to `ctx.location.directory` when session lookup fails (ctx.session.get rejects) and to `event.location.directory` when both session lookup fails and ctx.location is absent; assert candidate passed to `deps.resolveMainRoot`.
  - guard swallows injected resolver errors and tries the next candidate; assert both candidates attempted and guard proceeds with the resolved one.
  - guard with no resolvable root/candidates and no `deps.mainRoot` returns silently without throwing; a session mock that would throw is not surfaced and no `handleSessionBoundary` call happens.
  - guard ignores V1 `ctx.worktree`/`ctx.directory`/`event.directory`: ctx has only those fields, no `location`, session lookup fails, deps.resolveMainRoot spy must not be called; guard no-ops.
  - guard still fails closed for a bound session when its directory lookup fails even if main root came from `ctx.location.directory` fallback and `isSessionBound` returns true (assert rejects with `/guard blocked|directory/i` and boundary not called).
- [ ] **Step 2: Run `npm test`, verify the new tests fail.**
- [ ] **Step 3: Implement** the guard root resolution in `index.js` as specified (replace `resolveGuardProjectRoot`/`resolveGuardMainRoot`; keep `createSliceGuard` delegation and error propagation for bound sessions intact). Ensure resolution errors are swallowed per candidate including injected resolver throws; no `process.cwd()` fallback.
- [ ] **Step 4: Run `npm test` and `npm run check`; verify PASS** including all existing lifecycle/guard tests.
- [ ] **Step 5: Commit** — `git add index.js tests/slice/plugin-slice.test.mjs && git commit -m "fix(slice): resolve guard root from V2 locations and session lookup"`.
