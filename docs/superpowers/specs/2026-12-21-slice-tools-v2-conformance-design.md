# Slice Isolation Plugin V2 Conformance Design

## Context and Intent

SOWA's slice-isolation slice introduced seven plugin tools (`sowa_slice_start`,
`sowa_slice_resume`, `sowa_slice_close`, `sowa_slice_abort`,
`sowa_slice_discard`, `sowa_slice_recover`, `sowa_slice_status`), a session
directory adapter, and a session context guard. That slice was verified against
mocked OpenCode V2 boundaries. On the live OpenCode V2.3.2 host the slice tool
and session/guard plumbing does not conform to the actual API:

- All seven tool definitions use `inputSchema`, while V2 `Tool.Info` requires
  `input` (JSON Schema).
- All seven tool executors return a plain string (or JSON string for status),
  while V2 tool execution requires a `Tool.Result` object (`{ content,
  metadata? }`). The core runtime evaluates `"output" in result`; a string
  throws the observed `a is not an Object (evaluating '"output"in a')` error.
- The slice tools derive the project root from `context.worktree`,
  `context.directory`, or `context.cwd`. V2 `Tool.Context` exposes only
  `sessionID`, `agent`, `messageID`, `id`, `progress`, `cancel/signal`; none of
  those directory fields exist. The fallback `process.cwd()` resolves to the
  host server directory (`C:\Users\vkukm` in the live observation), so
  `sowa_slice_status` failed with `git worktree list --porcelain failed in
  "C:\Users\vkukm" (exit 128) ... not a git repository`.
- The slice session adapter reads `session.directory`, while V2
  `Session.Info` stores the directory at `session.location.directory`.
  Session lookup and slice lifecycle session moves therefore fail against a
  live V2 session object.
- The slice guard derives its project root from `ctx.worktree`,
  `ctx.directory`, or `event.directory`, none of which exist on the V2 plugin
  context or hook event. It falls back to `process.cwd()`, and
  `resolveGuardMainRoot` swallows the git failure by returning `null`, which
  makes the guard a silent no-op on the live host.
- None of the seven slice tools sets `options: { codemode: false }`; on the live
  host they are exposed only through Code Mode (`tools.sowa_slice_*`), unlike
  `sowa_compact`, which is a direct tool callable as a normal function.
- The existing slice tests assert the non-conforming contract
  (`def.inputSchema`, string/JSON string return values, V1 contexts such as
  `{ worktree: ... }`, and sessions shaped `{ id, directory }`), so the unit
  suite stayed green while the live host failed.

This is a follow-up slice to the closed slice-isolation slice (`16819b4` is the
slice base that already contains the feature code) and the closed
compaction/auto-start slice. It is a single isolated slice; stage framing is
not applicable (no multi-slice stage). The SOWA repository's
`.sowa/config.json` currently enables `compaction.mode: "auto"` and
`execution.auto_start: true` with `worktree.enabled: false` and
`sandbox.enabled: false`; this slice does not modify that file.

## Goals

- Make the seven slice tools conform to the OpenCode V2.3.2 tool contract:
  schemas declared as `input` JSON Schema, registered as direct tools
  (`options: { codemode: false }`), and successful executions returning
  `Tool.Result` objects with `content` containing the existing human-readable
  text or JSON status text.
- Resolve the project root and main repository root for slice tools from the
  V2 session location (`ctx.session.get({ sessionID })` →
  `session.location.directory`) and the repository root resolver, never from
  removed V1 context fields or `process.cwd()`.
- Make the slice session adapter read `session.location.directory` using the
  same shared V2 session resolver that compaction already uses.
- Make the slice guard resolve its project root from the V2 plugin location
  (`ctx.location.directory`), event location when present, or test/dependency
  injections, and read bound-session directories via the updated V2 session
  adapter; the guard must not silently fall back to the server working
  directory.
- Consolidate the V2 session/repository root helpers in a neutral shared
  module with one implementation used by compaction, slice tools, the slice
  session adapter, and the slice guard.
- Update the slice plugin tests to exercise the V2 contract so the unit suite
  catches contract regressions; keep lifecycle, state, CLI, and compaction
  behavior unchanged.
- Update `README.md` to document that the slice plugin tools are direct tools
  and return `Tool.Result` content.

## Non-Goals

- Changing slice lifecycle semantics, state machine phases, merge/teardown
  behavior, CLI commands, or sandbox/portproxy logic.
- Changing compaction behavior, compaction policy resolution, or
  `sowa_compact` (including its `Tool.Result` implementation already fixed in
  `fcf99ec`).
- Changing the `.sowa/config.json` schema or enabling worktree/sandbox
  isolation in the SOWA repository.
- Adding new tools, new session hooks, new workflow tokens, or changing
  `rules/workflow.md`.
- Live-host automated testing: tests remain mocked at host boundaries.
- Backwards compatibility with V1-shaped tool contexts, session records, or
  plugin contexts for the slice tools; conformance targets OpenCode V2.3.2.
- Reworking unrelated helpers such as `isChildSession` logging or compaction
  event subscription internals.

## Constraints and Verified Facts

- SOWA is pure ESM JavaScript with zero runtime dependencies, Node.js `>=20`,
  `node:test`, and permanent checks `npm run check` / `npm test` from
  `AGENTS.md`.
- OpenCode V2.3.2 `packages/schema/src/tool.ts` defines:
  - `Tool.Info` with required `input: ValueSchema` (JSON Schema, Standard
    Schema, or Effect schema), optional `options` where
    `options: { codemode: false }` makes a tool directly callable, and
    `execute(input, context) => Effect<Result<Output>, Error>` (Promise plugin
    adapter returns `Promise<Tool.Result>`).
  - `Tool.Result` = `{ output?, content?: string | ReadonlyArray<Content>,
    metadata? }`; without a declared `output` schema, `content` is required
    and `output` must be absent.
  - `Tool.Context` contains `sessionID`, `agent`, `messageID`, `id`,
    `progress`, and `cancel/signal` (Promise plugin adds `signal`). There is no
    `worktree`, `directory`, or `cwd` field.
- OpenCode V2.3.2 `packages/core/src/tool/runtime.ts` executes
  `"output" in result` on the returned value; returning a string throws.
- OpenCode V2.3.2 `packages/schema/src/session.ts` defines `Session.Info` with
  `location: { directory: AbsolutePath, workspaceID?: WorkspaceID }` and
  optional `subpath`; there is no top-level `directory` field. `session.move`
  accepts `{ sessionID, directory, workspaceID?, delivery? }`.
- OpenCode V2.3.2 `packages/plugin/src/promise/plugin.ts` types the plugin
  `Context.location` as `Location.Info` (`{ directory, workspaceID?,
  project: { id, directory, canonical } }`); the V2 server plugin docs describe
  `ctx.location` as the location where the plugin instance is loaded (not the
  server process working directory). The slice guard still treats the session
  location (looked up with the same `resolveSessionDirectory` verified live by
  `sowa_compact`) as its first dynamic candidate, with `ctx.location.directory`
  and `event.location.directory` as fallbacks.
- The compaction slice's `scripts/compaction/root.mjs` already implements
  `resolveRepositoryRoot(startDir)`, `resolveSessionDirectory(ctx, sessionID)`,
  and `resolveEventDirectory(event)` against V2 shapes: it unwraps `{ data }`
  or direct session objects, validates `session.location.directory` as an
  existing absolute directory, ignores `subpath`, and resolves the nearest
  `.git` directory/file ancestor before falling back to a `.sowa/config.json`
  ancestor or the start directory. Its unit tests pass. This slice extends
  `resolveSessionDirectory` to also reject envelope-style failure results
  (`response.error != null`, `response.ok === false`, or
  `response.response.ok === false`) before unwrapping `data`, preserving the
  old session-controller error semantics while V2 rejections propagate through
  the awaited lookup call.
- `rules/workflow.md` section 7 already tells the model to call
  `sowa_slice_start`, `sowa_slice_close`, etc.; `sowa_compact` is registered as
  a direct tool with `options: { codemode: false }`. Slice tools are currently
  Code Mode-only because they omit `options`.
- The live host in this environment is OpenCode V2.3.2. A live direct
  `sowa_compact` call worked after the compaction fix, and a live Code Mode
  `tools.sowa_slice_status({})` call reproduced the wrong-root failure
  (`C:\Users\vkukm`). Live smoke testing of `sowa_slice_status` after this
  slice is a manual check; automated tests mock the host.

## Approaches Considered

- **Root/session resolution structure:**
  - **A (chosen): extract shared neutral module.** Move
    `resolveRepositoryRoot`, `resolveSessionDirectory`, and
    `resolveEventDirectory` to `scripts/root.mjs`; keep
    `scripts/compaction/root.mjs` as a re-export so existing compaction imports
    and tests remain valid. Slice tools, the session controller, and the guard
    import the shared module. One V2 implementation for every consumer, no
    drift; only a small move plus re-export.
  - **B (rejected): import `scripts/compaction/root.mjs` directly from
    `index.js`.** Avoids a new module but couples slice isolation to the
    compaction feature's naming and layer.
  - **C (rejected): duplicate resolvers in `index.js`.** Smallest file count
    but sustains two V2 session/root implementations, which is the class of
    divergence that caused this defect.
- **Slice tool exposure:**
  - **Direct tools (chosen): set `options: { codemode: false }` on all seven
    slice tools.** Matches `sowa_compact`, matches the workflow text telling the
    model to call `sowa_slice_start` / `sowa_slice_close` directly, and keeps
    the operations available as normal function calls.
  - **Code Mode-only (rejected): leave `options` unset.** Forces the model to
    invoke slice tools through `execute` JavaScript and is inconsistent with
    the compaction gate tool and workflow phrasing.
- **Tool result wrapping:**
  - **Chosen:** return `{ content }` with the existing formatted text (or JSON
    string for `sowa_slice_status`) as `content`; no `output` field because no
    output schema is declared.
  - **Rejected:** declare output schemas and add structured `output` payloads;
    this changes the model-visible shape and is unnecessary for the fix.
- **Root resolution for slice tools and guard:**
  - **Chosen:** derive the tool project root from the session lookup
    (`resolveSessionDirectory` → `resolveRepositoryRoot`); for the guard,
    try dependency injection first, then the session location through the same
    V2 resolver, then `ctx.location.directory` and `event.location.directory`
    when present, resolving the main root with the existing git/deps path.
    Never fall back to `process.cwd()`.
  - **Rejected:** require the model to pass an explicit cwd/repository path in
    tool input; changes tool schemas and duplicates information already in the
    session location.

## Design

### Shared V2 root/session module (`scripts/root.mjs`)

- Create `scripts/root.mjs` containing the current implementations of:
  - `resolveRepositoryRoot(startDir)`: validates an absolute existing
    directory, ascends to the nearest ancestor containing `.git` (directory or
    file, covering linked worktrees and submodules), and only if none exists
    ascends to the nearest ancestor with a regular `.sowa/config.json`, else
    returns the start directory.
  - `resolveSessionDirectory(ctx, sessionID)`: requires
    `ctx.session.get`; awaits the lookup; rejects errors (including rejected
    promises); rejects envelope failures (`response.error != null`,
    `response.ok === false`, `response.response.ok === false`) with the
    existing `Session lookup for "<id>" failed: <detail>` wording; unwraps
    `{ data }` when present; validates identity when `session.id` is present;
    requires `session.location.directory` and validates it as an existing
    absolute directory; ignores `session.subpath`.
  - `resolveEventDirectory(event)`: validates `event.location.directory`.
- Shared resolver error wording is authoritative: `createSessionController`
  and slice tools/tests adopt `Session lookup requires ctx.session.get` etc.
  instead of the old slice-only messages; the slice test for missing session
  methods is updated to the shared message rather than adding duplicate
  translations.
- `scripts/compaction/root.mjs` becomes a re-export:
  `export { resolveRepositoryRoot, resolveSessionDirectory, resolveEventDirectory } from '../root.mjs';`
  so all compaction imports and `tests/compaction/root.test.mjs` continue to
  pass unchanged.
- `index.js` imports `resolveRepositoryRoot` and `resolveSessionDirectory` from
  `./scripts/root.mjs` for slice tool root resolution and the session
  controller. It must not keep a second session/root resolver for slice
  isolation.

### Slice tools (`index.js`)

All seven definitions (`sowa_slice_start`, `sowa_slice_resume`,
`sowa_slice_close`, `sowa_slice_abort`, `sowa_slice_discard`,
`sowa_slice_recover`, `sowa_slice_status`) change as follows:

- Add `options: { codemode: false }`.
- Rename the schema property from `inputSchema` to `input`; keep the existing
  JSON Schema content and field constraints unchanged:
  - start: required `spec`, `plan`; optional `sliceId`; all non-empty strings;
    `additionalProperties: false`.
  - resume/close/abort/recover: required `sliceId`; non-empty string;
    `additionalProperties: false`.
  - discard: required `sliceId`; optional boolean `force`;
    `additionalProperties: false`.
  - status: optional `sliceId`; no required fields;
    `additionalProperties: false`.
- Wrap every successful execute result in a `Tool.Result` object:
  `{ content: <string> }`. The formatted text/JSON payload stays the same as
  today (`formatSliceRecordResult(...)` for lifecycle actions and
  `JSON.stringify(rows, null, 2)` for status). Errors continue to throw the
  existing actionable `Error`/`SliceError` wrappers.
- Root resolution:
  - Replace the synchronous `resolveToolProjectRoot(context, deps)` V1 lookup
    with two async helpers with explicit precedence:
    - `resolveToolProjectRoot(ctx, context, deps, toolName) -> Promise<string>`:
      1. A non-empty string `deps.projectRoot` returns `path.resolve(value)`.
      2. Otherwise a non-empty string `deps.cwd` returns
         `path.resolve(value)`.
      3. Otherwise read the session id from the tool context
         (`context.sessionID`/`sessionId`/`session.id`), require it, call the
         shared `resolveSessionDirectory(ctx, sessionID)`, then
         `resolveRepositoryRoot(sessionDirectory)` to obtain the session
         checkout root. For a linked worktree this is the worktree root; for a
         subdirectory of the main checkout this is the main root.
      4. If no injected project root and no session context/lookup exists,
         throw `Error("<toolName> requires a session context or a configured
         project root to resolve the repository root")`. Never fall back to
         `process.cwd()` or V1 context fields.
    - `resolveToolMainRoot(ctx, context, deps, toolName, projectRoot?) ->
      Promise<string>`:
      1. A non-empty string `deps.mainRoot` returns `path.resolve(value)`
         immediately as a short-circuit; it does not call
         `resolveToolProjectRoot` and therefore works without a session
         context (used by `sowa_slice_status` with dependency injection).
      2. Otherwise use the supplied `projectRoot` argument or await
         `resolveToolProjectRoot(ctx, context, deps, toolName)`.
      3. Resolve the main root through `deps.mainRoot(projectRoot)` when it is
         a function, else `deps.resolveMainRoot(projectRoot)` when it is a
         function, else `gitModule.resolveMainRoot(projectRoot)`; validate the
         result is a non-empty path and resolve it.
  - `sowa_slice_start` always resolves `projectRoot` first (needed for
    `inputRoot`), then resolves `mainRoot` with that projectRoot, and passes
    `mainRoot` and `inputRoot: projectRoot`. Thus start requires a session
    context or injected `deps.projectRoot`/`deps.cwd`, even when
    `deps.mainRoot` is injected. Lifecycle's `NOT_MAIN_WORKTREE` check still
    rejects a session whose checkout root is a linked worktree (projectRoot !=
    mainRoot), while a session in a subdirectory of the main checkout resolves
    projectRoot to main root and is accepted.
  - The lifecycle action tools (`resume`, `close`, `abort`, `discard`,
    `recover`) require a session id via `requireToolSessionId` and resolve
    `mainRoot` through `resolveToolMainRoot`; a string `deps.mainRoot`
    short-circuits, otherwise the session lookup path is used.
  - `sowa_slice_status` does not require a session id: it calls
    `resolveToolMainRoot` directly, so it works without a session only when
    `deps.mainRoot` (or injected `deps.projectRoot`/`deps.cwd`) supplies a
    root; with no session id and no injection it throws the actionable
    `<tool>` project-root error rather than guessing a directory.
- Keep `registerSliceTools` registration failure isolation, tool names, input
  validation, child/lifecycle calls, result formatting, and hook wiring
  unchanged.

### Session controller (`createSessionController` in `index.js`)

- `getDirectory(sessionId)` delegates to the shared
  `resolveSessionDirectory(ctx, sessionId)`, so it reads
  `session.location.directory`, accepts direct or `{ data }` session records,
  validates identity only when `session.id` is present (live V2 records
  include it), rejects missing/malformed/non-existent locations, rejects
  lookup failures including envelope failures, and rejects missing
  `ctx.session.get` using the shared resolver's `Session lookup requires
  ctx.session.get` message.
- `capabilities` remains the same (`getDirectory`/`move` booleans).
- `move(sessionId, directory)` keeps sending
  `ctx.session.move({ sessionID, directory })` and propagates rejection/error
  responses; valid V2 move input is `{ sessionID, directory }`.
- Existing behavior where a missing session method rejects with an actionable
  error remains; only the exact error wording follows the shared resolver.

### Slice guard (`createSliceGuard` in `index.js`)

- `resolveGuardMainRoot(ctx, event, deps)` (extracting the hook session id with
  `readGuardSessionId(event)`) resolves the main root in this precedence
  order:
  1. A non-empty string `deps.mainRoot` returns `path.resolve(value)`
     immediately (test/dependency injection).
  2. Otherwise build candidate project roots in order:
     - raw `deps.projectRoot`, then raw `deps.cwd` when non-empty strings;
     - the session checkout root: when a hook session id exists, call the
       shared `resolveSessionDirectory(ctx, sessionId)` and then
       `resolveRepositoryRoot(sessionDirectory)`;
     - `resolveRepositoryRoot(ctx.location.directory)` when
       `ctx.location.directory` is a non-empty string;
     - `resolveRepositoryRoot(event.location.directory)` when
       `event.location.directory` is a non-empty string.
  3. For each candidate, try `deps.mainRoot(candidate)` (when function),
     `deps.resolveMainRoot(candidate)` (when function), else
     `gitModule.resolveMainRoot(candidate)`, and validate/resolve the result.
     Any failure (validation, session lookup, injected resolver throw, or git
     failure) is caught and the next candidate is tried.
  4. If no candidate resolves, return `null`; the guard returns silently. Root
     resolution never throws and never falls back to `process.cwd()` or V1
     `ctx.worktree`/`ctx.directory`/`event.directory` fields.
- Because the session location is tried first after explicit dependency
  injection, the guard uses the same live-verified V2 lookup as slice tools
  even if `ctx.location.directory` is absent in some host context; the
  documented V2 `ctx.location.directory` and `event.location.directory` remain
  fallbacks.
- `createSliceGuard` keeps the same phase behavior: check
  `isSessionBoundToSlice` with the resolved mainRoot, then read the bound
  session's directory via `createGuardSessionAdapter` (now using the V2
  `session.location.directory` resolver), then delegate to
  `handleSessionBoundary`, propagating blocked results and throwing on
  directory read failures. A bound session still fails closed even when the
  main root was found through a fallback candidate and the later session
  directory lookup fails.
- Tests/dependency injection can still supply `deps.mainRoot` and
  `deps.isSessionBound`/lifecycle seams; injected resolver errors are
  swallowed as root-resolution failure (guard no-op) rather than blocking
  generation, while errors from `handleSessionBoundary`/bound-session
  directory reads still propagate.

### Tests and documentation

- Update `tests/slice/plugin-slice.test.mjs`:
  - Tool definition tests assert `def.options` deep-equals
    `{ codemode: false }`, `def.input` shape/required/additionalProperties,
    and `'inputSchema' in def === false`.
  - Every direct tool `execute` call in tests is updated to expect a
    `Tool.Result` object with a string `content`; assertions parse or match
    `result.content` and assert `content` is a string and `output` is absent.
  - Tool root-resolution tests use V2 session records
    `{ location: { directory: <existing temp dir> } }` (wrapped and direct)
    and assert `deps.resolveMainRoot`/`deps.mainRoot` receive the resolved
    checkout root; test the missing-session/no-root error for status; test
    that V1 context fields (`worktree`/`directory`) are not used to bypass the
    V2 resolution; add coverage for a session in a linked worktree resolving
    project root to the worktree and main root to the main checkout where
    feasible using temporary git fixtures, and for a subdirectory session
    resolving to the main checkout root.
  - Session controller tests use `location.directory` session objects (wrapped
    and direct, with real temporary directories for existence checks), reject
    wrong identity/error/malformed location, and keep move tests for the V2
    `{ sessionID, directory }` payload.
  - Guard tests use `ctx.location.directory` (or `deps.mainRoot`) and V2
    session objects with `location.directory`; no test relies on
    `ctx.worktree`/`ctx.directory`/`event.directory`.
  - Add a guard test proving that `ctx.location.directory` reaches
    `resolveMainRoot`/boundary handling and that a guard with no resolvable
    project root and no deps/mainRoot returns silently without calling
    `process.cwd()`-dependent git operations; add tests for candidate
    precedence (session location before `ctx.location.directory`), for an
    injected resolver throw being swallowed with the next candidate tried,
    and for a bound session failing closed when its directory lookup fails
    even when main root came from `ctx.location.directory`.
- `tests/compaction/root.test.mjs` keeps all existing assertions passing
  through the `scripts/compaction/root.mjs` re-export and gains envelope
  failure cases for `{ response: { ok: false } }` / `{ ok: false }` response
  shapes; its existing test expectations remain unchanged. Optionally add a
  small assertion that the neutral `scripts/root.mjs` exports the same
  functions.
- Update `README.md` slice-isolation section to state the slice plugin tools
  are registered as direct tools (`options: { codemode: false }`) and return
  `Tool.Result` text/JSON content; keep existing opt-in/default wording and
  contract tokens intact.
- `rules/workflow.md`, `scripts/check-contracts.mjs`, agent prompts, and
  `tests/compaction/contracts.test.mjs` require no content changes unless a
  token check is added; existing contract checks must pass.
- Automated tests never invoke a live OpenCode host. Manual live smoke after
  implementation: call `sowa_slice_status` directly on the running host and
  confirm it returns a Tool.Result content string rather than a contract
  error.

## Failure Handling Summary

| Situation | Behavior |
|---|---|
| Session lookup missing/fails for a slice tool | Tool throws actionable error naming the tool; no lifecycle mutation; no `process.cwd()` fallback. |
| Session lookup returns envelope failure (`error`, `ok:false`, `response.ok:false`) | Shared resolver rejects with `Session lookup for "<id>" failed: <detail>`; tool/controller propagate. |
| Session location malformed or directory missing | Shared resolver rejects with actionable error; tool reports wrapped error; session controller/guard propagate error. |
| `sowa_slice_start` called from a linked worktree / non-main checkout | `projectRoot` resolves to worktree root; `inputRoot` differs from `mainRoot`; lifecycle rejects `NOT_MAIN_WORKTREE` as before. |
| `sowa_slice_status` without session context and without injected root | Actionable tool error; no filesystem/listStatus call to a guessed root. |
| `sowa_slice_status` without session context but with `deps.mainRoot`/`deps.projectRoot`/`deps.cwd` | Root short-circuit/injection works; status returns content JSON without a session lookup. |
| Non-git directory / guard project root unavailable / injected resolver throws | Guard catches the failure, tries remaining candidates, and returns silently when none resolve; no generation error; no `process.cwd()` lookup. |
| Bound session directory unreadable | Guard throws blocking error as before. |
| Tool host returns/rejects error | Tool throws/forwards actionable error; `Tool.Result` only on success. |
| Tool registration fails | Existing isolated warnings; plugin setup continues. |
| Compaction `sowa_compact` | Unchanged; still uses its own controller/tool and shared root module behavior through re-export. |

## Acceptance Criteria

1. `scripts/root.mjs` exports `resolveRepositoryRoot`,
   `resolveSessionDirectory`, and `resolveEventDirectory` with the current
   compaction behavior plus envelope-failure rejection; `scripts/compaction/root.mjs`
   re-exports them; existing compaction root tests and their assertions pass
   (with added envelope-failure cases); `index.js` has no second V2
   session/root resolver for slice isolation.
2. All seven slice tool definitions set `options: { codemode: false }` and
   declare JSON Schema as `input` (no `inputSchema`), with the same
   properties, required fields, and `additionalProperties: false` as before;
   each successful execute returns a `Tool.Result` object `{ content: string }`
   (no `output` field), with lifecycle action text and JSON status payloads
   preserved inside `content`; errors remain actionable throws; registration
   failure isolation is unchanged.
3. Slice tools resolve the project root from the tool context session id via
   the V2 shared resolver (`session.location.directory` → repository root) or
   explicit `deps.projectRoot`/`deps.cwd` injection (precedence: `projectRoot`,
   then `cwd`, then session lookup). `resolveToolMainRoot` short-circuits a
   non-empty string `deps.mainRoot` before requiring a project root, otherwise
   resolves project root and then main root through the existing
   injected/git path. Start passes the checkout root as `inputRoot` while
   resolving `mainRoot` separately (preserving `NOT_MAIN_WORKTREE` rejection).
   Tools never read `context.worktree`/`context.directory`/`context.cwd` or
   fall back to `process.cwd()`. Missing session/root produces the actionable
   `<toolName> requires a session context or a configured project root to
   resolve the repository root` error; status works without a session only
   when `deps.mainRoot`/`deps.projectRoot`/`deps.cwd` injection supplies a root.
4. The shared `resolveSessionDirectory` (used by `createSessionController` and
   slice tools) reads `session.location.directory`, accepts direct and
   `{ data }` records, validates identity when present, rejects lookup
   failures (`error`, `ok:false`, `response.response.ok:false`, rejected
   promise, missing `ctx.session.get` with `Session lookup requires
   ctx.session.get`), and rejects missing/malformed/non-existent locations.
   `createSessionController.getDirectory` delegates to it; `move` keeps the
   V2 `{ sessionID, directory }` payload and error propagation; slice tests
   expecting the old message wording are updated to the shared wording.
5. `createSliceGuard` resolves its main root by precedence: string
   `deps.mainRoot` short-circuit; else candidate project roots in order of
   raw `deps.projectRoot`/`deps.cwd`, session checkout root via shared
   `resolveSessionDirectory` + `resolveRepositoryRoot`, `ctx.location.directory`
   (resolved with `resolveRepositoryRoot`), and `event.location.directory`
   (resolved with `resolveRepositoryRoot`); each candidate is tried through
   injected `deps.mainRoot`/`deps.resolveMainRoot` or git, and all
   resolution/validation/injected-resolver errors are swallowed to try the
   next candidate, returning `null` (silent guard) when none resolves. There is
   no `process.cwd()` or V1 `ctx.worktree`/`ctx.directory`/`event.directory`
   fallback. Bound-slice blocking, rollback/confirm behavior, session
   directory read via V2 `location.directory`, and `handleSessionBoundary`
   delegation remain intact; bound directory read errors still fail closed.
6. Tests updated/added cover the V2 `input` schema and direct `options`,
   `Tool.Result` return shape for every slice tool, V2 location-based root and
   session resolution, missing-session/root errors, guard V2 location and
   silent no-root behavior, and keep all prior lifecycle/guard assertions;
   `npm run check` and `npm test` pass.
7. `README.md` documents direct slice tools and `Tool.Result` content; no
   changes to `rules/workflow.md` tokens, `scripts/check-contracts.mjs`, slice
   lifecycle/state/CLI modules, compaction behavior, `AGENTS.md`,
   `package.json`, or `.sowa/config.json`; code comments do not cite
   documentation/spec/plan files.
8. Manual live-host smoke (outside automated tests): on the running OpenCode
   V2.3.2 host, a direct `sowa_slice_status` call returns a `content` result
   instead of a contract/root error; generation hooks on an unbound session
   continue without guard errors (guard session-location resolution uses the
   same shared V2 resolver; `ctx.location.directory` is the documented plugin
   location). Remaining live bound-session move/guard behavior is reported as
   manual verification if not exercised.
