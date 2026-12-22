# SOWA Workflow Compaction and Auto-Start Execution Design

## Context and Intent

SOWA injects workflow rules into top-level OpenCode V2 sessions and registers six
workflow subagents. At two points the rules currently ask the owner to compact
the session context manually:

- after `writing-plans`, at the stop gate before execution;
- after `slice-verifier` returns `PASS`.

OpenCode V2 exposes `ctx.session.compact({ sessionID })` to server plugins, so
SOWA can request compaction itself. The owner also wants to configure this
behavior per repository in `.sowa/config.json` and, when a plan is ready and
compaction has completed, have execution start automatically without a separate
owner message.

This is a single isolated slice of SOWA; stage framing is not applicable. It
builds on the slice-isolation feature that also owns `.sowa/config.json`; the
slice-isolation slice must be closed and its working tree clean before this
slice's implementation begins, and the workflow rules must compose with its
conditional isolation section. `.sowa/config.json` is the format for consumer
repositories; the SOWA repository itself does not add this file.

## Goals

- Add a `compaction` section to the committed `.sowa/config.json` that selects
  whether gate compaction is `manual` (current behavior), `auto` (SOWA requests
  it), or `off` (no compaction at gates).
- Add an `execution.auto_start` setting that, when explicitly enabled together
  with `compaction.mode: "auto"`, makes the plugin start plan execution in a new
  turn after a SOWA-requested plan-gate compaction succeeds.
- Keep missing or invalid configuration safe and backward compatible: missing
  config means `manual` and no automatic execution; invalid plugin config logs a
  warning and falls back to the same defaults without breaking plugin setup.
- Keep workflow bootstrap text independent of configuration so prefix caching
  stays aligned; the `sowa_compact` tool is the policy point that returns the
  mode-specific directive to the model.
- Preserve the invariant that execution never begins in the same turn as
  `writing-plans`; auto-start only follows a completed compaction and starts a
  new turn, with the workflow bootstrap re-injected by the existing `context`
  hook.
- Work in every repository shape: non-git directories, git repositories with
  isolation disabled, repositories with worktree isolation enabled, sessions in
  subdirectories, and sessions moved into a slice worktree. Compaction behavior
  never requires git or a worktree; isolation behavior remains configured by the
  existing `worktree`/`sandbox` sections.
- Integrate with the existing strict `.sowa/config.json` schema without two
  divergent readers or validators of the same file.
- Keep the existing host compaction pipeline authoritative for how compaction
  is performed: summary vs native, model, retention tokens, and background
  behavior remain OpenCode settings.

## Non-Goals

- A SOWA-owned summary implementation (`compaction.method: "sowa"` or similar),
  custom summary prompts/models, or overriding host compaction settings.
- Configurable per-call `delivery` for compaction, per-gate modes, route
  selection, or configuration of the execution route.
- Auto-starting execution after `slice-verifier PASS`, starting the next slice,
  or automatically approving a plan without the repository opting in through
  committed configuration.
- Detecting workflow gates from filesystem changes, message text heuristics, or
  subagent output parsing without a model tool call.
- Durable pending state, crash recovery, automatic retry of failed compaction or
  failed prompt injection, or exactly-once guarantees across process restarts.
- Changing slice-isolation configuration semantics, isolation lifecycle, or the
  contents of `worktree` / `sandbox` sections.
- New CLI commands, TUI screens, or secrets handling in `.sowa/config.json`.

## Constraints and Verified Facts

- SOWA is pure ESM JavaScript with zero runtime dependencies, Node.js `>=20`,
  `node:test` tests, and `npm run check` / `npm test` as permanent checks. Unit
  tests mock the OpenCode V2 host; live host behavior is verified manually.
- OpenCode V2 plugin API facts (from the V2 server plugin docs and OpenAPI):
  - `ctx.session.compact({ sessionID, id?, delivery? })` admits a compaction
    inbox item and returns that item, not a completed summary. Compaction runs
    at the next safe point / step boundary; default delivery is `steer` and runs
    before prompts still waiting; `queue` preserves queue order. There is no
    method parameter in the request body. Repeated requests while one is pending
    may coalesce into the pending request.
  - Compaction events are `session.compaction.started` (data includes
    `sessionID`, `reason`, optional `inputID`), `session.compaction.ended`
    (data includes `sessionID`, `reason`, summary text, model/cost/tokens), and
    `session.compaction.failed` (data includes `sessionID`, `reason`, `error`,
    optional `inputID`). Event envelopes carry optional `location`; in live
    OpenCode V2.3.2 execution and compaction events may be published without
    `location`, so the controller uses `event.location.directory` when present
    and resolves `session.location.directory` through `ctx.session.get`
    otherwise.
  - Execution events are `session.execution.started`, `session.execution.succeeded`,
    `session.execution.failed`, and `session.execution.interrupted`; data
    includes `sessionID`. `location` is optional on these events and is
    typically absent in live OpenCode V2.3.2; policy resolution falls back to
    the session location lookup.
  - `ctx.session.prompt({ sessionID, text, id?, metadata?, delivery?, resume? })`
    admits a user prompt; `id` makes retries idempotent, `metadata` is stored but
    not shown to the model, and `resume: false` adds without starting the agent.
  - `session.prompt` submission runs session `prompt` hooks; synthetic messages,
    shell messages, compaction controls, and move controls do not. Prompt hooks
    receive the admitted prompt and session ID.
  - `Session.Info` exposes the session location as `location.directory`
    (not a top-level `directory`) and has an optional `subpath`. Session lookup
    may return a `{ data: session }` wrapper or the session object. Plugin
    `ctx.location` exposes `directory` and `project` (`id`, `directory`,
    `canonical`).
  - `ctx.event.subscribe({ types, signal })` streams public events from the
    connected server; a plugin can return a cleanup function that aborts the
    stream.
  - `ctx.tool.transform` registers tools; a tool definition has `options` such
    as `codemode` (a direct tool uses `codemode: false`). Tool executors receive
    the session ID and context; `ctx.session.get` exposes `parentID` to
    distinguish child sessions.
  - Compaction is lossy for the model transcript: summary plus recent tokens
    kept by host settings. Compaction method (summary vs provider-native), model,
    and retention are host/provider configuration, not per-request arguments.
  - SOWA already registers `context`, `compaction`, and `generate` session hooks
    to inject the workflow bootstrap; the `compaction` hook adds the bootstrap to
    the summarization request and the `context` hook re-injects it for top-level
    sessions.
- `.sowa/config.json` is already defined by the slice-isolation design as a
  committed repository-root JSON file with strict unknown-key and type
  validation; its current loader accepts only top-level `worktree` and `sandbox`
  keys and normalizes values to camelCase. It is read by the slice CLI;
  isolation must remain opt-in and unchanged when the file is absent. Existing
  slice config tests assert the exact normalized `{ filePresent, worktree,
  sandbox }` result shape and fail-closed `SliceError` behavior.
- Live OpenCode V2 behavior of `ctx.session.compact` event timing,
  `started.data.inputID` matching the admitted inbox item and coalescing,
  `session.prompt` injection starting a new turn, tool registration as a direct
  tool, and session move during auto-start must be confirmed with a live-host
  spike during implementation; mock tests alone do not prove host behavior.

## Approaches Considered

- **Compaction trigger:** (a) call `ctx.session.compact` directly from the
  `sowa_compact` tool during the model turn; (b) record a pending gate in the
  tool and request compaction on `session.execution.succeeded` from the plugin.
  Chosen: (b). It guarantees the stop-gate report is generated with the full
  context, avoids mid-turn compaction ordering ambiguity, and makes the
  transition to a new execution turn explicit. (a) was rejected because the
  "next step boundary" would occur inside the same turn and its effect on the
  final report is not guaranteed.
- **Gate detection:** model calls a SOWA tool at each gate (chosen) vs plugin
  watches filesystem plan writes or verifier tool output (rejected). The gates
  are semantic conversation states; tool calls match the existing prompt-driven
  orchestration and avoid brittle heuristics.
- **Configuration source:** extend the committed `.sowa/config.json` (chosen) vs
  OpenCode plugin options in `opencode.json(c)`. `.sowa/config.json` is already
  the repository-level SOWA configuration contract and travels with the repo and
  its worktrees. Plugin `ctx.options` remains a developer/test injection seam,
  not a second user-facing configuration source.
- **Config shape:** orthogonal `compaction.mode` and `execution.auto_start` with
  validation dependency (chosen) vs one combined preset enum such as
  `autopilot` (rejected). Orthogonal fields keep compaction at the slice-PASS
  gate independent from plan-gate execution start and make the dependency
  explicit.
- **Config ownership:** one shared strict repository config module for the file
  schema and parsing (chosen) with slice preflight retained in slice config and
  a plugin-only non-throwing policy wrapper (rejected: two independent readers
  that each allowlist the other sections).
- **Root resolution:** derive from session/event location and ascend to the
  nearest git root, falling back to the nearest `.sowa` ancestor for non-git
  directories (chosen) vs trusting `ctx.location` or a single top-level session
  directory field (rejected: changes after `session.move`, unsupported field).
- **Compaction method:** host pipeline through `ctx.session.compact` (chosen)
  vs SOWA-generated summary through the `compaction` hook (deferred, non-goal).
  The host already owns summary/native selection, models, cost, and retention;
  duplicating it would create two sources of truth.
- **Pending state:** in-memory per plugin runtime keyed by session (chosen) vs
  durable storage. In-memory is fail-closed: after a plugin or server restart
  there is no automatic compaction or execution start, and the owner continues
  manually.

## Configuration

`.sowa/config.json` at the repository root gains two optional top-level
sections; existing `worktree` and `sandbox` sections keep their documented
schema and defaults.

```json
{
  "compaction": {
    "mode": "manual",
    "method": "host"
  },
  "execution": {
    "auto_start": false
  }
}
```

### Fields and Defaults

- `compaction.mode`: `"manual"` (default) | `"auto"` | `"off"`.
  - `manual`: a `sowa_compact` call returns a directive telling the model to
    stop and tell the owner to compact context manually, matching current
    workflow behavior.
  - `auto`: a `sowa_compact` call records the pending gate; the plugin requests
    compaction after the current execution turn succeeds.
  - `off`: a `sowa_compact` call returns a directive to proceed without
    mentioning compaction; the stop gate still requires a separate owner
    message to start execution.
- `compaction.method`: `"host"` (default and only accepted value in this
  slice). Any other value is invalid configuration. The value documents that
  SOWA delegates to `ctx.session.compact` and host compaction settings.
- `execution.auto_start`: boolean, default `false`. `true` is valid only when
  `compaction.mode` is `"auto"`; otherwise validation fails closed with an
  actionable error. It applies only to the `plan_ready` gate, never to
  `slice_pass`.
- Unknown keys at any level, wrong types, or unsupported enum values are
  invalid configuration, consistent with existing strict validation.
- `compaction.delivery` is not configurable; SOWA uses the host default
  request behavior (`steer`).

### Loading, Ownership, and Error Boundaries

- A single shared repository config module owns reading `.sowa/config.json`,
  JSON/BOM parsing, the complete top-level schema
  (`worktree`, `sandbox`, `compaction`, `execution`), and normalization. It
  throws the existing typed config error (`SliceError` with the existing codes
  and details) on parse/read/schema failures, so strict callers keep fail-closed
  behavior.
- `scripts/slice/config.mjs` keeps its exported API and normalized result shape:
  `validateConfigObject(raw)` delegates to the shared validator and returns only
  `{ worktree, sandbox }`; `loadConfig(mainRoot, opts)` loads and validates the
  shared config, then runs the existing sandbox `${VAR}` environment preflight
  only when `sandbox.enabled`, and returns `{ filePresent, worktree, sandbox }`.
  The sandbox environment preflight is not part of the shared schema loader, so
  a missing sandbox environment variable cannot turn a valid compaction policy
  into a fallback. Existing slice config tests continue to pass unchanged.
- Slice CLI, slice plugin tools, and the session guard continue to call the
  strict slice API and fail closed on invalid configuration.
- The plugin owns a separate non-throwing policy wrapper that reads the shared
  config (schema only) for the session location, extracts
  `{ mode, method, autoStart }`, and on any read/parse/validation/lookup error
  logs a `[sowa]` warning and returns the manual defaults. This wrapper is the
  only place where invalid config degrades to defaults; it never throws into
  plugin setup or hooks.
- Missing `.sowa/config.json`, missing sections, or missing fields use the
  defaults above without a warning. Configuration is re-read at each decision
  point (tool call, compaction scheduling, post-compaction decision), so edits
  apply without plugin reload.

### Repository Root Resolution

The plugin needs the repository root at each decision point to read
`.sowa/config.json` and to validate/normalize repository-relative paths.

- Source directory: from tool execution use `ctx.session.get({ sessionID })`
  (unwrapping `{ data: session }` when present), validate `session.location.directory`
  is a non-empty absolute directory; `session.subpath`, when present, does not
  change config root resolution because config lives at the repository root.
  From events use `event.location.directory` when present; when
  `event.location` is absent or null, resolve `session.location.directory`
  through the shared V2 session lookup (`ctx.session.get`). A malformed
  present location, or a lookup failure, is a resolution failure.
- Ascend from the session directory to the nearest ancestor containing `.git`
  (directory or file, which covers worktrees and submodules); that directory is
  the repository root, and config is read only from `<root>/.sowa/config.json`.
  This bounds config lookup to the repository and avoids reading a nested stray
  `.sowa` directory inside a git repository.
- If no `.git` ancestor exists (non-git directory), ascend to the nearest
  ancestor containing `.sowa/config.json`; that directory is the root. If none
  exists, the session directory is the root and config is treated as missing
  (manual defaults).
- Resolution failures use the same fail-safe boundary as invalid config: plugin
  policy returns manual defaults with a warning; scheduling and post-compaction
  decisions fail closed and clear pending state without automatic actions.
- Plan paths are repository-relative POSIX paths (for example
  `docs/superpowers/plans/foo.md`) relative to the resolved root. After a slice
  move the worktree is the new root and the committed spec/plan retain the same
  relative path, so the stored path remains valid.

### Repository and Isolation Cases

All behavior below is driven by configuration; compaction/auto-start never
requires git or a worktree.

| Case | Config | Compaction / auto-start behavior | Isolation interaction |
|---|---|---|---|
| Any directory, no `.sowa/config.json` | defaults | `manual`, `auto_start: false`; `sowa_compact` returns the manual directive; no compaction request, no prompt injection. | None; slice tools are no-ops/fail closed per slice rules only if called. |
| Non-git directory with `.sowa/config.json` (`compaction`/`execution`, isolation disabled or absent) | valid compaction policy | Policy read from the nearest `.sowa` ancestor; auto compaction and auto-start work in place; relative plan path is validated under that root. | No git/worktree operations; if isolation is configured without git, slice lifecycle fails closed independently. |
| Git repository, isolation disabled | valid compaction policy | Policy read from `<git root>/.sowa/config.json`; auto flow happens in the current checkout; no `sowa_slice_*` calls required by isolation rules. | None. |
| Git repository, worktree isolation enabled (`worktree.enabled: true`, sandbox on/off) | valid compaction + isolation | Auto-start prompt starts a new turn; by workflow rules the model calls `sowa_slice_start` before executing tasks, then executes the plan in the worktree from the same repo-relative path. Config is read from the worktree root, where `.sowa/config.json` is committed. | `sowa_slice_start` moves spec/plan and the session; pending state is keyed by session ID and survives the move. `slice_pass` order: PASS → `sowa_slice_close` success → `sowa_compact(slice_pass)` in main. Close failure stops without scheduling compaction. |
| Session in a repository subdirectory / `subpath` present | any | Root is the nearest git root (or nearest `.sowa` only when no git); paths and prompt text are explicitly repository-relative. | Worktree root is still resolved from the session's current location. |
| Session currently in an active slice worktree | any | Current location root is the worktree root (nearest `.git` file); policy read there; events and pending state remain keyed by session ID. | After `sowa_slice_close` returns the session to main, later decisions read the main root config. |

## `sowa_compact` Tool

A server tool named `sowa_compact` is registered through `ctx.tool.transform`
for every location regardless of configuration, as a direct tool
(`options: { codemode: false }`), so workflow rules stay static and prefix
caching is unaffected. Tool registration failures are isolated like agent and
hook registration failures and never break plugin setup.

- Input schema: `gate` is required and must be `"plan_ready"` or `"slice_pass"`;
  `plan_path` is required for `plan_ready` and not used for `slice_pass`.
- `plan_path` validation: must be a non-empty string, reject NUL, absolute
  paths (POSIX or Windows drive/UNC), and any `..` path segment; backslashes are
  normalized to `/` and leading `./` removed. The normalized repository-relative
  path must resolve to an existing regular file inside the resolved repository
  root (realpath containment check). Invalid input returns an actionable tool
  error/directive without recording pending state.
- The executor rejects or no-ops child/subagent sessions (using the existing
  session `parentID` check) and returns a short directive telling the caller the
  tool is only for top-level workflow orchestration.
- Behavior by current config and available host capabilities:
  - If automatic capabilities are unavailable (`ctx.event.subscribe`,
    `ctx.session.compact`, `ctx.session.prompt`, or the event loop subscription
    could not be started), the tool logs a warning and behaves like `manual`
    (returns the manual directive and promises no automatic step).
  - `manual`: returns a directive to stop the current turn and tell the owner to
    compact context manually, then wait for the owner's next message.
  - `off`: returns a directive to continue without any compaction instruction;
    the stop gate still ends the turn and waits for the owner.
  - `auto` + `slice_pass`: records pending gate `slice_pass` and returns a
    directive that compaction will run automatically after the turn; the model
    stops and waits for the owner, with no automatic execution.
  - `auto` + `plan_ready`:
    - `execution.auto_start: false`: records pending `{ gate, planPath }` and
      returns a directive that compaction is scheduled after this turn and will
      run before the next model call/waiting prompts; the owner may send the
      next instruction when ready, and no automatic execution prompt is injected.
    - `execution.auto_start: true`: records pending `{ gate, planPath }` and
      returns a directive that compaction and then execution will start
      automatically after this turn completes; the current turn still only
      emits the stop-gate report.
- The tool never requests compaction directly and never starts execution itself;
  it only records intent and returns the directive. A repeated `sowa_compact`
  call for the same session overwrites the prior pending record (logged).
  Pending records are bounded (at most 256 sessions, oldest evicted) and expire
  after 15 minutes (checked lazily on tool calls and events).

## Automatic Compaction and Auto-Start Flow

State is held in memory per plugin runtime, keyed by session ID. Each pending
record holds the gate, normalized plan path (for `plan_ready`), a phase, a
monotonic generation token, the creation timestamp, and the compaction request
identifier once known.

1. At a gate the model calls `sowa_compact`. In `auto` mode the tool records a
   pending record in phase `awaiting_turn_end` and the model finishes its turn
   with the stop-gate report. Nothing is compacted or started in that turn.
2. When the plugin receives `session.execution.succeeded` for a session with a
   pending `awaiting_turn_end` record, it re-reads the current policy from the
   event's location root when present, otherwise from the session location
   resolved via `ctx.session.get`; if still `auto`, it moves the record to
   phase `requesting` and calls `ctx.session.compact({ sessionID })`. Nothing
   is compacted while the gate turn is running.
   - `session.compaction.started` events may arrive before the `compact()`
     promise resolves; the plugin buffers observed started events (bounded and
     short-lived) per session while in `requesting`.
   - Calling `ctx.session.compact()` wakes the runner, which publishes
     `session.execution.started` before `session.compaction.started` (observed
     live in OpenCode V2.3.2). While in `requesting` or `awaiting_compaction`,
     that expected `session.execution.started` is ignored and does not cancel
     the pending record; `session.execution.failed` or
     `session.execution.interrupted` still cancels it.
   - When `ctx.session.compact()` resolves, the returned admitted inbox item ID
     becomes the expected request ID. It is matched against buffered or future
     `session.compaction.started.data.inputID`.
   - Only an exact match correlates the compaction as SOWA-originated and moves
     the record to phase `correlated`.
   - If `compact()` rejects, or a started event arrives with a different
     `inputID` (including coalescing into an existing pending compaction), or no
     correlation is established, the pending record is cleared, a warning is
     logged, and no automatic execution starts.
3. While `correlated`:
   - a second `session.compaction.started` for the session makes correlation
     ambiguous: clear pending, log, never inject;
   - `session.compaction.ended` for the session completes the compaction;
   - `session.compaction.failed` for the session clears pending with a warning.
   - Any `session.execution.failed` or `session.execution.interrupted` for the
     session in a pending phase cancels pending and prevents injection.
   - `session.execution.started` in `awaiting_turn_end` or `correlated` cancels
     pending; in `requesting` or `awaiting_compaction` it is ignored because the
     compaction request itself wakes the runner. The generation token ensures a
     late `compact()` resolution cannot resurrect a cleared record.
   - Any admitted user prompt for the session cancels pending (owner took over).
     This is enforced by a plugin `prompt` session hook; the plugin clears
     pending before its own injected prompt so its own submission is not treated
     as an owner takeover.
   - Compaction events for other sessions are ignored. Compaction events for the
     session that occur without a correlated pending request (for example host
     automatic compaction) are ignored.
4. On `session.compaction.ended` for a correlated pending record, re-read
   policy from the event's location root when present, otherwise from the
   session location resolved via `ctx.session.get`, and check current
   capabilities:
   - `plan_ready` with `compaction.mode: "auto"` and `execution.auto_start: true`:
     clear the pending record, then inject one prompt with
     `ctx.session.prompt({ sessionID, text, metadata, delivery: "steer",
     resume: true })`. `metadata` includes
     `{ source: "sowa.auto_execute", gate: "plan_ready", plan_path }`. `text` is
     concise: it names the repository-relative plan path and instructs the model
     to execute the saved plan now following the SOWA workflow rules; detailed
     rules stay in the bootstrap that the existing `context` hook re-injects.
     If the prompt call rejects, log a warning and leave execution to the owner;
     no retry.
   - `plan_ready` with `auto_start: false`, `slice_pass`, or config that is no
     longer auto/auto-start: do not inject; clear pending.
   - A duplicate `ended` event cannot inject because pending is cleared before
     the prompt call (single-shot state transition; no generated message `id` is
     assumed).
5. Failure and cleanup paths clear pending state without retry and without
   starting execution:
   - `session.execution.failed` or `session.execution.interrupted` in
     `awaiting_turn_end` cancels automation;
   - missing host capability or subscription start failure logs a warning and
     makes the tool return the manual directive;
   - plugin setup returns a cleanup function that aborts the event subscription
     and clears pending state; the subscription loop logs and stops on abort;
   - expired or evicted pending records are cleared without side effects.
6. The injected prompt starts a new turn after compaction. The invariant
   "execution never starts in the `writing-plans` turn" is preserved: the
   execution turn is a separate, plugin-injected turn with compacted context and
   re-injected workflow rules. With worktree isolation enabled, the workflow
   rules make the model call `sowa_slice_start` before executing tasks in the new
   turn; the recorded repository-relative plan path remains valid after the spec
   and plan are transferred into the worktree.

## Workflow Rules and Repository Contracts

- `rules/workflow.md` section 5 (stop gate after `writing-plans`): after saving
  the plan, the model calls `sowa_compact` with gate `plan_ready` and the
  repository-relative plan path, then reports only the saved plan path, task
  count, and recommended route, and ends the turn. It must not call
  `executing-plans`, `subagent-driven-development`, `plan-executor`, or
  `task-verifier` in that turn. The tool directive determines what the report
  says about compaction: manual owner action, no compaction mention (`off`),
  automatic compaction with owner-triggered or automatic execution after it
  (`auto` / `execution.auto_start`). Owner route override remains available only
  when execution waits for the owner's next message; automatic execution chooses
  the route by task count.
- `rules/workflow.md` section 6 (after `slice-verifier PASS`): call
  `sowa_slice_close` first when worktree isolation is active, and only after it
  succeeds call `sowa_compact` with gate `slice_pass`; if close fails, stop and
  escalate without scheduling compaction. Without isolation, call
  `sowa_compact` with gate `slice_pass` directly. In `auto` mode compaction runs
  after the turn and the model stops; there is no automatic start of a next
  slice. Manual mode keeps the reminder to the owner; `off` omits compaction
  mention.
- The workflow text is static and mode-independent; mode-specific behavior is
  communicated through the tool directive so injected bootstrap text and prefix
  caching remain stable.
- The conditional slice-isolation workflow section stays intact. When isolation
  is enabled and auto-start injects the execution prompt, the workflow still
  requires `sowa_slice_start` before executing tasks; the session move and
  worktree transfer must work in that turn.
- `scripts/check-contracts.mjs` validates the new workflow tokens/tool contract
  and keeps existing hygiene rules. `README.md` documents the `compaction` and
  `execution` config sections, defaults, opt-in auto-start behavior, that plan
  approval and route override are removed only when `execution.auto_start: true`
  (preserved in manual/off and `auto` with `auto_start: false`), host-owned
  compaction method, and repository-shape behavior (no config, non-git,
  isolation disabled/enabled).

## Failure Handling Summary

| Situation | Behavior |
|---|---|
| No `.sowa/config.json`, missing sections/fields | `manual`, `auto_start: false`; existing behavior unchanged. |
| Non-git directory without `.sowa/config.json` | Same defaults; session directory is the root; no git/worktree commands. |
| Invalid plugin config (bad JSON, unknown key, bad type/enum, `auto_start` without `compaction.mode: "auto"`) | Plugin logs `[sowa]` warning and falls back to `manual` / `auto_start: false`; no automatic action. Slice CLI still fails closed per its existing contract. |
| Missing sandbox `${VAR}` in environment | Slice preflight fails closed; shared schema validation succeeds and compaction policy is still read normally. |
| Session location lookup/resolution failure | Plugin policy falls back to manual defaults with a warning; scheduling/post-compaction decisions fail closed and clear pending. |
| Event has no `location` | Policy is read from the session's `location.directory` resolved via `ctx.session.get`; if that lookup fails, pending is cleared with a warning and no automatic action occurs. |
| Event has a malformed `location.directory` | Fail closed with a warning; no session-location fallback and no automatic action. |
| `sowa_compact` called from a child session or with invalid gate/plan path | No pending state; actionable tool error/directive. |
| Config changes after tool call | Policy re-read at scheduling and injection; auto action skipped if no longer enabled. |
| Gate turn fails or is interrupted after tool call | Pending cleared; no compaction request, no execution start. |
| `ctx.session.compact` admission throws | Pending cleared; warning logged; no execution start. |
| Compaction event ordering/coalescing: early `started`, no matching `inputID`, second `started`, uncorrelated `ended`/`failed` | Buffered early `started` is reconciled after `compact()` resolves; any mismatch/ambiguity clears pending, logs, and never injects. |
| `session.compact` wakes the runner and emits `execution.started` before `compaction.started` | Expected host behavior; `execution.started` in `requesting`/`awaiting_compaction` is ignored and correlation proceeds. |
| Owner prompt admitted while pending | `prompt` hook clears pending; no automatic injection. |
| Compaction fails or is uncorrelated | Ignored/fail closed; no execution start; warning logged on failure. |
| Compaction succeeds with `auto_start: false` or gate `slice_pass` | Pending cleared; no prompt injected. |
| Injected execution prompt rejects | Warning logged; pending cleared; owner triggers execution manually. |
| Host lacks `event.subscribe` / `session.compact` / `session.prompt` or subscription fails to start | Warning logged; `sowa_compact` returns manual directive; plugin setup still succeeds. |
| Plugin unload/restart while pending | Cleanup aborts subscription and clears pending; in-memory state lost; no automatic action after restart. |

## Acceptance Criteria

1. With no `.sowa/config.json` or without `compaction`/`execution` sections,
   behavior is unchanged (`manual`, `auto_start: false`), existing tests and
   contract checks pass, and no compaction request or automatic prompt injection
   occurs; the same holds in a non-git directory.
2. The shared config module accepts `compaction` and `execution` alongside
   existing `worktree`/`sandbox`, applies defaults, rejects unknown keys, invalid
   types/enums, non-`host` methods, and `execution.auto_start: true` unless
   `compaction.mode` is `"auto"`; slice `validateConfigObject`/`loadConfig` keep
   their existing normalized `{ worktree, sandbox }` / `{ filePresent, worktree,
   sandbox }` shapes and fail-closed `SliceError` behavior, and the sandbox
   `${VAR}` preflight remains slice-only.
3. Plugin config reads are best-effort and runtime-reloaded per decision point;
   invalid/unreadable plugin config or root-resolution failure logs a warning and
   falls back to manual defaults without failing plugin setup, hooks, or
   sessions; slice CLI/tools/guard still fail closed on the same invalid file.
4. Repository root resolution uses `Session.Info.location.directory` for tool
   calls; event-driven policy reads use `event.location.directory` when
   present and fall back to `Session.Info.location.directory` via
   `ctx.session.get` when the event carries no location. The resolved root
   chooses the nearest `.git` ancestor (directory or worktree/submodule `.git`
   file), reads only `<root>/.sowa/config.json`, falls back to the nearest
   `.sowa` ancestor only when no git ancestor exists, and otherwise treats
   config as missing; `session.subpath` does not redirect config lookup, and
   no top-level session `directory` field is assumed.
5. Repository/isolation cases behave as documented: non-git with config works
   without any git/worktree operation; git with isolation disabled runs auto flow
   in place with no slice lifecycle call; git with worktree isolation enabled
   starts the slice (`sowa_slice_start`) before executing tasks from the
   repository-relative plan path in the new turn; `slice_pass` calls
   `sowa_slice_close` successfully before `sowa_compact(slice_pass)`; sessions in
   a subdirectory and inside an active worktree resolve the correct config root.
6. `sowa_compact` is registered on setup as a direct tool
   (`options: { codemode: false }`), works for both gates and all modes, rejects
   child sessions, validates normalized repository-relative `plan_path` shape
   and existing file containment for `plan_ready`, and returns the mode- and
   gate-appropriate directive without requesting compaction or starting
   execution directly; repeated calls overwrite pending; registration failure
   does not break setup.
7. In `auto` mode the plugin requests compaction only after
   `session.execution.succeeded` for a pending top-level session, buffers early
   `started` events until `compact()` resolves, ignores the expected
   `session.execution.started` emitted by the compaction wake in
   `requesting`/`awaiting_compaction`, correlates `started.data.inputID` with the
   returned inbox item ID, ignores unrelated or host compaction events, and
   treats mismatches, coalescing, second `started`, failed/interrupted execution
   events, unexpected `execution.started`, owner prompts, failures, expiry,
   eviction, and missing host capabilities fail-closed with pending cleared and
   no injection.
8. Only a SOWA-originated, correlated, completed `plan_ready` compaction with
   current `execution.auto_start: true` injects one prompt with the recorded
   normalized repository-relative plan path, metadata, `delivery: "steer"`, and
   `resume: true`; duplicate `ended` events cannot inject twice; `slice_pass`,
   `auto_start: false`, failed/interrupted turns, failed compaction, uncorrelated
   events, or prompt rejection never start execution; pending is bounded to 256
   sessions with 15-minute expiry; setup returns a cleanup that aborts the
   subscription and clears pending.
9. The injected prompt starts a new turn after compaction with concise
   plan-execution text; workflow bootstrap is re-injected by the existing
   `context` hook; the `writing-plans` turn itself never begins implementation;
   workflow rules document `sowa_compact` at both gates, the stop gate, the
   isolation ordering, and mode-independent text; contract checks and README
   describe defaults, opt-in auto-start, removed plan approval/route override
   only with `execution.auto_start: true`, and repository-shape cases.
10. `execution.auto_start: true` removes the owner plan-approval and
    route-override pause only as an explicit committed-config opt-in; with
    `auto_start: false` or manual/off mode the owner starts the next step in a
    separate message; `auto` with `auto_start: false` returns a directive that
    compaction is scheduled and runs before the next model call/waiting prompt.
11. Live OpenCode V2 behavior (direct tool registration, `started.inputID`
    correlation/coalescing, event ordering, prompt injection starting a new turn,
    and slice session move during auto-start) is confirmed with a live-host
    spike; runtime capability checks fail closed without it. If the live host is
    unavailable during verification, the plan records it as an explicit expected
    `Not verified` item rather than `PASS` (owner-approved option A).
