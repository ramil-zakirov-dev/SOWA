# Small-Plan Compaction Skip and Subagent Execution Design

## Context and Intent

SOWA currently calls `sowa_compact` with gate `plan_ready` after
`writing-plans` and, in `auto` mode, compacts context before execution starts.
For a small plan (1-2 tasks), that compaction is unnecessary overhead and is
lossy for the model transcript, while task execution is already isolated in
subagents.

The owner wants 1-2 task plans to skip plan-gate compaction and proceed to
execution in the same session, without weakening the stop gate or independent
verification. Every task must still be implemented by a `plan-executor`
subagent and verified by `task-verifier`, and final slice verification remains
`slice-verifier`. Plans with 3 or more tasks keep the current compaction and
auto-start behavior.

This is a single isolated slice of SOWA; stage framing is not applicable. It
extends the existing compaction/auto-start feature without changing
`.sowa/config.json` schema or slice-isolation behavior.

## Goals

- Skip plan-gate compaction when the saved plan contains exactly 1 or 2 task
  headings matching `^### Task \d+:`.
- Preserve the stop gate: `writing-plans` still ends with the gate report and
  never starts implementation in the same turn.
- Preserve automatic execution after the gate turn when
  `compaction.mode: "auto"` and `execution.auto_start: true`: the plugin
  injects the execution prompt after `session.execution.succeeded` directly,
  without waiting for compaction events.
- When execution waits for the owner (`manual`, `off`, or `auto` with
  `execution.auto_start: false`), do not ask the owner to compact a 1-2 task
  plan; the owner's next message starts execution in the same session.
- Make `plan-executor` per task the execution route for every plan size; remove
  the 1-2 task inline self-implementation route.
- Keep task counting deterministic in the plugin by reading the validated plan
  file, while keeping workflow rules static and mode-independent.
- Fail safe to the current compaction behavior when the task count cannot be
  determined reliably or is not 1 or 2.
- Preserve runtime configuration reload, fail-closed controller behavior,
  bounded pending state, owner-prompt cancellation, cleanup, and all existing
  slice and compaction contracts.

## Non-Goals

- Configurable threshold for small plans; the threshold is fixed at 1-2 tasks.
- Skipping or changing compaction at `slice_pass`, or changing next-slice
  brainstorming behavior.
- New `.sowa/config.json` keys, new CLI commands, or new plugin tools.
- Starting execution in the same turn as `writing-plans`.
- Changing compaction method, host-owned compaction pipeline, or compaction
  behavior for 3+ task plans.
- Changing `execution.auto_start` validation or allowing it outside
  `compaction.mode: "auto"`.
- Durable pending state, retries, or exactly-once guarantees across restarts.
- Removing the owner route override when execution waits for the owner.
- Live OpenCode V2 host tests; host boundaries remain mocked in unit tests and
  verified manually.

## Constraints and Verified Facts

- SOWA is pure ESM JavaScript with zero runtime dependencies, Node.js `>=20`,
  `node:test`, and permanent checks `npm run check` and `npm test`.
- `rules/workflow.md` section 5 requires `sowa_compact(plan_ready)` after saving
  a plan, forbids implementation in the `writing-plans` turn, and currently
  routes 1-2 tasks inline (`superpowers:executing-plans`) and 3+ tasks to
  `plan-executor` per task.
- `sowa_compact` validates and normalizes `plan_path` against the resolved
  repository root before using it; the normalized path is stored in pending
  gate state.
- In `auto` mode the controller currently compacts on
  `session.execution.succeeded` for a pending `awaiting_turn_end` gate, then
  injects the execution prompt only after a correlated
  `session.compaction.ended`.
- `sowa_compact` returns directives without requesting compaction or starting
  execution directly; workflow rules stay static and prefix-cache friendly.
- The controller already re-reads policy at scheduling and post-compaction
  decision points, cancels pending on owner prompts and execution
  failure/interruption, clears pending before injecting a prompt, and uses a
  generation token to prevent late async transitions from resurrecting cleared
  state.
- Existing contract tests assert section 5 calls `sowa_compact` before the
  report, forbids same-turn execution, keeps workflow text mode-independent,
  and documents auto-start, isolation ordering, and repository shapes in
  `README.md`.

## Approaches Considered

- **Turn boundary:** (a) preserve the stop gate, end the turn with the report,
  and inject the next execution turn without compaction when auto-start is
  enabled (chosen); (b) start task execution immediately in the
  `writing-plans` turn for 1-2 tasks (rejected). (b) removes the stop gate and
  owner review in `manual`/`off`, breaks the existing same-turn invariant, and
  makes plugin auto-start irrelevant for small plans.
- **Decision point:** (a) the model calls `sowa_compact` for every plan and the
  plugin counts tasks from the validated plan file and returns the directive
  (chosen); (b) the model counts tasks and conditionally skips the tool call
  (rejected). (b) makes the plugin unable to distinguish a skipped gate from a
  missing gate, prevents auto-start injection, and duplicates policy in prompt
  text.
- **Task counting:** (a) plugin parses the plan file for `^### Task \d+:`
  (chosen); (b) trust a task count supplied by the model as a tool argument
  (rejected). The plan path is already validated and the format is fixed by
  workflow rules, so plugin-side counting is deterministic and avoids a new
  tool argument that could disagree with the file.
- **Execution route:** (a) always `plan-executor` per task with
  `task-verifier` per task (chosen); (b) keep inline self-implementation for
  1-2 tasks (rejected). The owner wants every task executed in a subagent even
  when compaction is skipped.
- **Skip scope by mode:** (a) skip plan-gate compaction for 1-2 task plans in
  all modes (chosen); (b) skip only in `auto` mode (rejected). The owner's rule
  is based on plan size, and compacting a 1-2 task plan is unnecessary
  regardless of mode; `auto_start` still controls only whether the next turn
  starts automatically.

## Behavior

### Task counting and skip decision

- For gate `plan_ready`, after `plan_path` is normalized and validated, the
  plugin reads the plan file and counts lines matching `^### Task \d+:` using
  multiline matching (the same pattern workflow rules use).
- `skipCompaction` is `true` only when the count is exactly 1 or 2.
- Counts of 0, 3 or more, or a read failure do not skip compaction and keep
  current behavior. A read failure logs a `[sowa]` warning and proceeds with
  the normal compaction path.
- The decision is captured in the pending gate record at tool-call time and is
  not recomputed when the gate turn ends; later edits to the plan file before
  the turn ends do not change the recorded decision.
- `slice_pass` never sets `skipCompaction`.

### `sowa_compact` directives

`buildCompactionDirective` gains a `skipCompaction` input (default `false`) and
returns a plan-gate directive that never instructs compaction when it is
`true`:

- `manual`: stop the current turn, report the saved plan path, task count, and
  route, and wait for the owner's next message to start execution; do not ask
  the owner to compact manually.
- `off`: return the existing `off` directive unchanged — the model is told to
  proceed without mentioning compaction in the owner-facing report, finish the
  gate report, end the turn, and wait for the owner's next message.
- `auto` with `execution.auto_start: false`: compaction is skipped; stop,
  produce only the stop-gate report, end the turn, and wait for the owner's
  next instruction; no execution starts automatically.
- `auto` with `execution.auto_start: true`: compaction is skipped; SOWA will
  start execution automatically in a new turn after this turn completes; in
  this turn only produce the stop-gate report and do not start execution.

For `auto` mode and `skipCompaction: true`, the tool still records a pending
gate (for both `autoStart` values) so the post-turn policy re-read remains
authoritative. For `manual`/`off`, or when automation capabilities are
unavailable, no pending gate is recorded and the directive falls back to
manual-like no-compaction waiting. The skip path reuses the existing
`canAutomate()` capability predicate: active event subscription plus
`ctx.session.compact` and `ctx.session.prompt` functions must all be available,
even though the skip path never calls `ctx.session.compact`. If any of these
capabilities is unavailable, the tool logs a warning and returns the
manual-like no-compaction directive (not the old manual directive that asks the
owner to compact manually) and records no pending gate. For 3+ tasks and
`slice_pass`, directives and pending behavior are unchanged.

### Controller behavior for skipped compaction

- Pending records include `skipCompaction` (default `false`); `registerGate`
  rejects non-boolean values and rejects `skipCompaction: true` with gate
  `slice_pass`.
- On `session.execution.succeeded` in `awaiting_turn_end`, the controller
  re-reads policy as today.
- For a `plan_ready` record with `skipCompaction: true`:
  - policy `mode: "auto"` and `autoStart: true`, with automation capabilities
    available (`canAutomate()`: active subscription, `ctx.session.compact`, and
    `ctx.session.prompt`): clear pending and immediately submit one execution
    prompt with `delivery: "steer"`, `resume: true`, metadata
    `{ source: "sowa.auto_execute", gate: "plan_ready", plan_path }`, and text
    that instructs execution of the saved plan and states compaction was
    skipped rather than completed;
  - policy `mode: "auto"` with `autoStart: false`, or policy no longer `auto`:
    clear pending without requesting compaction and without injecting;
  - missing automation capabilities or policy read failure: clear pending with
    a warning and inject nothing;
  - a prompt rejection logs a warning and is not retried.
- The skip path never calls `ctx.session.compact` and never waits for
  compaction events. Uncorrelated compaction events remain ignored.
- Duplicate `session.execution.succeeded` events, owner prompts,
  execution failure/interruption, expiry, eviction, and cleanup cannot produce
  a second injection or resurrect a cleared record; pending is cleared before
  prompt submission and the generation guard remains authoritative.
- Existing `buildAutoExecutePrompt(planPath)` behavior for the compacted path
  remains unchanged. A distinct prompt builder or option is used for the
  skipped-compaction path.
- `inspect` snapshot exposes `skipCompaction` for observability/tests.

### Workflow rules and contracts

- `rules/workflow.md` section 5 still calls `sowa_compact` with gate
  `plan_ready` and the repository-relative plan path before the report, still
  forbids `executing-plans`, `subagent-driven-development`, `plan-executor`,
  and `task-verifier` in the `writing-plans` turn, and still ends the turn.
- The report remains only saved plan path, task count, and recommended route.
  Route is `plan-executor` subagent per task for every task count; the 1-2
  inline route is removed.
- When the directive enables auto-start (with compaction or with skipped
  compaction), execution starts only in the plugin-injected new turn, with no
  same-turn execution. When waiting for the owner, the owner's next message
  starts execution and may still override the route in one sentence.
- `rules/workflow.md` section 6 defaults to `plan-executor` per task for all
  sizes, keeps `task-verifier` per task and `slice-verifier` at the end, and
  preserves inline execution only when the owner explicitly overrides the
  route when starting execution.
- Section 7 isolation text covers an auto-started execution turn after the plan
  gate whether compaction ran or was skipped; `sowa_slice_start` still precedes
  task execution and uses repository-relative spec and plan paths.
- Workflow text stays static and mode-independent (no config key names or mode
  names in sections 5-7).
- `scripts/check-contracts.mjs` and `tests/compaction/contracts.test.mjs` keep
  existing contract tokens and add assertions for the skip-compaction path,
  subagent-only default route, and no same-turn execution. `README.md`
  documents small-plan skip behavior, task counting and fail-safe fallback,
  auto-start without compaction, route change, mode behavior, and the
  live-host verification caveat; contract tests assert the documentation.
- The shipped `sowa-config` skill references are part of the configuration
  contract and must match the plugin: `skills/sowa-config/references/schema.md`
  updates `compaction.mode` behavior (`manual` no longer always asks for manual
  compaction; `auto` does not always request host compaction) and
  `execution.auto_start` (prompt injection after a `plan_ready` compaction or
  skipped compaction, route override pause removal, `slice_pass` exclusion);
  `skills/sowa-config/references/assessment.md` updates compaction/auto-start
  recommendations and risk notes for 1-2 task plans. `scripts/check-contracts.mjs`
  gains required-token checks for these reference contracts, with tests that
  removing a required token is reported.

## Failure Handling Summary

| Situation | Behavior |
|---|---|
| Plan has 1 or 2 task headings | `skipCompaction: true`; no compaction at `plan_ready`. |
| Plan has 0 or 3+ task headings, or read fails | Normal compaction path; read failure logs a warning. |
| 1-2 tasks, `manual` mode | No compaction; directive waits for owner's next message; no pending gate. |
| 1-2 tasks, `off` mode | No compaction mention; waits for owner's next message; no pending gate. |
| 1-2 tasks, `auto` + `auto_start: false` | Pending gate records skip; after turn ends policy re-read, pending cleared, no compaction, no prompt. |
| 1-2 tasks, `auto` + `auto_start: true` | Pending gate records skip; after `session.execution.succeeded`, one prompt injected directly without compaction. |
| Config changes to `manual`/`off` or `auto_start: false` before turn ends | Pending cleared; no compaction and no prompt. |
| Automation capabilities unavailable (`canAutomate()` false: missing subscription, `compact`, or `prompt`) | Manual-like no-compaction directive; no pending gate; warning; no manual compaction request. |
| Owner prompt admitted while pending | Pending cancelled; no automatic prompt. |
| Execution failed/interrupted while pending | Pending cancelled; no automatic prompt. |
| Duplicate `succeeded` or duplicate events | Single-shot pending clear prevents duplicate injection; fail closed. |
| Prompt injection rejects | Warning logged; no retry; owner starts execution manually. |
| `slice_pass` gate | Unchanged; `skipCompaction` is rejected. |

## Acceptance Criteria

1. For `plan_ready`, the plugin counts `^### Task \d+:` lines in the validated
   plan file and sets skip behavior only for counts 1 and 2; 0, 3+, and read
   failures keep the current compaction path (read failure warns); the skip
   decision is captured at tool-call time and is not recomputed on
   `session.execution.succeeded` or when the plan file changes before the turn
   ends.
2. `sowa_compact` returns skip-aware directives for `manual`, `off`, `auto`
   with `autoStart: false`, and `auto` with `autoStart: true`; none of the
   skip directives instruct compaction, the `off` skip directive matches the
   existing `off` directive text (model told not to mention compaction in the
   owner-facing report), and 3+ task and `slice_pass` directives are unchanged.
3. In `auto` mode with a 1-2 task plan, the tool records a pending gate with
   `skipCompaction: true` for both `autoStart` values; in `manual`/`off` and
   when `canAutomate()` is false (missing subscription, `compact`, or `prompt`)
   it records no pending gate, logs a warning, and returns the manual-like
   no-compaction directive that does not ask the owner to compact manually.
4. On `session.execution.succeeded` for a skipped pending gate, the controller
   re-reads policy: with `auto` + `autoStart: true` and `canAutomate()` true it
   clears pending and injects exactly one prompt without calling
   `ctx.session.compact`; with `autoStart: false` or policy no longer `auto` it
   clears pending without injection; policy/capability failures clear pending
   with warnings.
5. The skipped-compaction prompt uses `delivery: "steer"`, `resume: true`, the
   existing auto-execute metadata shape, and text that states compaction was
   skipped; existing compacted-path prompt text remains unchanged; prompt
   rejection logs without retry.
6. Existing fail-closed guarantees hold for the skip path: owner prompt
   cancellation, execution failure/interruption, duplicate succeeded/events,
   expiry, eviction, cleanup, and generation guard prevent duplicate or
   resurrected injection; `registerGate` rejects invalid `skipCompaction` and
   `skipCompaction: true` on `slice_pass`.
7. `rules/workflow.md` keeps `sowa_compact(plan_ready)` before the report,
   preserves the same-turn execution prohibition and static mode-independent
   text, routes every task to `plan-executor` by default (1-2 no longer
   inline), keeps `task-verifier` and `slice-verifier`, preserves owner route
   override only when waiting, and covers skipped-compaction auto-start and
   isolation ordering in section 7.
8. `scripts/check-contracts.mjs`, contract tests, `README.md`, and the
   `sowa-config` skill references (`schema.md`, `assessment.md`) reflect and
   verify the small-plan skip behavior, task counting and fail-safe fallback,
   subagent-only default route, auto-start without compaction, mode behavior,
   updated skill configuration contract, and live-host verification caveat; all
   permanent checks (`npm run check`, `npm test`) pass.
9. Live OpenCode V2 behavior for the skip-compaction prompt injection and new
   turn remains verified manually and is recorded as expected `Not verified`
   in the plan when the live host is unavailable.
