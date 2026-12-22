# SOWA Slice-PASS Next-Slice Compaction and Brainstorming Transition Design

## Context and Intent

After `slice-verifier` returns `PASS`, SOWA currently always calls
`sowa_compact` with gate `slice_pass`. In `compaction.mode: "auto"` this
compacts the context after every slice, including the last slice of a stage and
isolated slices that were never framed by a stage. The `slice_pass` directive
also always says that no next slice will start, and the controller never
injects a continuation prompt for `slice_pass`.

This produces an unnecessary compaction at the end of a stage or after an
isolated slice, and gives the owner no transition message when another slice
does follow in the same stage.

The intended behavior is driven by the stage framing document at
`docs/superpowers/stages/<stage-id>-framing.md`:

- Closing an isolated slice via `sowa_slice_close` remains mandatory after
  every `slice-verifier PASS` when worktree isolation is active, before any
  next-slice branching; close failure always stops and escalates without
  compaction.
- If the current slice has a next slice in the same stage, SOWA compacts the
  context after the slice-PASS turn and then starts a new turn with a concise
  message that the slice completed successfully in that stage and that
  brainstorming and deep exploration of the next slice begin.
- If the current slice is the last slice in its stage, or the slice was done
  without stage framing, SOWA does not request compaction and does not inject a
  continuation prompt; the turn ends after the completion report and waits for
  the owner.

This is a single isolated slice of SOWA; stage framing is not applicable. It
changes only the `slice_pass` transition behavior described in
`docs/superpowers/specs/2026-12-21-workflow-compaction-autostart-design.md`;
the `plan_ready` stop gate and `execution.auto_start` semantics remain
unchanged.

## Goals

- Make the `slice_pass` gate conditional: it is used only when the current
  slice has a next slice in its current stage according to
  `docs/superpowers/stages/<stage-id>-framing.md`.
- Skip compaction and continuation entirely for the last slice of a stage,
  for a slice done without stage framing, and for an ambiguous Slice Map.
- Keep `sowa_slice_close` mandatory and unconditional after `slice-verifier
  PASS` when worktree isolation is active, before branching on the next slice
  and before any `sowa_compact` call.
- Carry `stage_id`, `slice_id`, and `next_slice_id` through `sowa_compact` into
  the pending gate so directives and post-compaction prompts can name the
  completed slice, its stage, and the next slice.
- In `compaction.mode: "auto"`, request host compaction after the slice-PASS
  turn succeeds, correlate it as today, and after `session.compaction.ended`
  inject exactly one prompt that starts a new turn for brainstorming and deep
  exploration of the next slice.
- Keep `manual` and `off` modes non-automatic: return a directive that carries
  the slice/stage/next-slice transition message and let the owner drive the
  next message; never record pending state or inject a prompt in those modes.
- Close the existing owner-takeover race by keeping the pending record in a
  `finalizing` phase while post-compaction policy is re-read asynchronously;
  owner prompts, cancellation, failures, and cleanup invalidate it so a late
  policy resolution cannot inject.
- Preserve `plan_ready` behavior (including `execution.auto_start` being
  plan-execution-only), child-session rejection, policy re-read, correlation,
  fail-closed handling, bounded pending state, and isolation close ordering.

## Non-Goals

- Parsing the Slice Map table or deciding slice order inside the plugin. The
  orchestrator reads `stage-framing.md` and supplies explicit slice context;
  the plugin validates shape and framing-file existence but does not infer the
  next slice from markdown or filesystem heuristics.
- Starting the next slice's implementation, approving a spec or plan, or
  executing a plan automatically. The injected prompt only starts brainstorming
  and deep exploration of the next slice as the first workflow step.
- Changing `agents/slice-verifier.md` or making the verifier own workflow
  transitions. The verifier remains read-only and only returns its verdict;
  post-PASS branching belongs to `rules/workflow.md` section 6.
- Changing `stage-framer`, `spec-reviewer`, `plan-executor`, or `task-verifier`
  contracts.
- Changing `.sowa/config.json` schema, defaults, validation, or the meaning of
  `execution.auto_start`; it continues to apply only to `plan_ready` automatic
  execution.
- Durable pending state, retry of failed compaction or prompt injection,
  exactly-once guarantees across restarts, or new CLI commands.
- Automatic compaction for the last slice of a stage, isolated slices without
  stage framing, ambiguous stage framing, or `slice_pass` calls missing
  stage/slice/next-slice context.

## Constraints and Verified Facts

- SOWA is pure ESM JavaScript with zero runtime dependencies, Node.js `>=20`,
  `node:test` tests, and permanent checks `npm run check` and `npm test`.
- Current workflow rules call `sowa_compact` with gate `slice_pass`
  unconditionally after `slice-verifier PASS`, after `sowa_slice_close` when
  worktree isolation is active; close failure stops without scheduling
  compaction (`rules/workflow.md` section 6).
- Current `sowa_compact` input schema has `gate` required and optional
  `plan_path` required only for `plan_ready`; `slice_pass` accepts no slice
  context (`index.js`, `createCompactionToolDefinition`).
- Current `buildCompactionDirective` for `auto` + `slice_pass` says no next
  slice and no automatic execution will start; manual/off directives have no
  slice transition context.
- Current controller pending records hold `gate` and `planPath`; snapshots
  expose those fields. On correlated `session.compaction.ended`, the record is
  deleted before policy is re-read asynchronously; only `plan_ready` with
  `compaction.mode: "auto"` and `execution.auto_start: true` injects one
  prompt (`scripts/compaction/controller.mjs`, `handleCompactionEnded`).
  `slice_pass` clears pending without injecting. Because pending is deleted
  before the asynchronous policy read, an owner prompt arriving during that
  window currently cannot cancel injection.
- `scripts/compaction/plan-path.mjs` already validates repository-relative
  file paths with NUL/absolute/`..` rejection, containment under the resolved
  repository root, regular-file checks, and realpath containment. The stage
  framing path check must reuse these rules rather than adding a second
  divergent path validator.
- OpenCode V2 `ctx.session.prompt({ sessionID, text, metadata, delivery,
  resume })` admits a prompt and starts a new turn when `resume: true`;
  `delivery: "steer"` is the existing pattern used for the `plan_ready`
  auto-execute prompt.
- The plugin's existing `context` session hook re-injects the workflow
  bootstrap on the new turn; the plugin's `prompt` hook clears pending state
  when an owner prompt is admitted, and a SOWA-injected prompt is safe because
  pending is cleared before injection.
- Stage framing documents use the path
  `docs/superpowers/stages/<stage-id>-framing.md`; `stage-framer` defines the
  Slice Map table with rows such as `S1`, `S2`, and the workflow passes the
  stage framing path to `spec-reviewer` and `slice-verifier` during a slice.
- `.sowa/config.json` in this repository already configures
  `compaction.mode: "auto"`, `compaction.method: "host"`, and
  `execution.auto_start: true`; no stage documents exist in the repository at
  the time of this design.
- `scripts/check-contracts.mjs` enforces required workflow tokens and agent
  sections; `tests/compaction/contracts.test.mjs` and
  `tests/slice/contracts.test.mjs` assert workflow and README contracts.
  Existing controller tests assert exact snapshot objects and call
  `slice_pass` without slice context; existing workflow tests assert the old
  "never starts a next slice" wording.

## Approaches Considered

- **Behavior after slice PASS:** (A) only report the next-slice transition and
  wait for the owner; (B) after automatic compaction inject one new-turn prompt
  that starts brainstorming and deep exploration of the next slice. Chosen: B,
  because the owner's requirement is to actually begin the next slice
  workflow, while manual/off modes still stop and wait for the owner.
- **Next-slice determination:** (1) orchestrator reads
  `docs/superpowers/stages/<stage-id>-framing.md` and passes explicit
  `stage_id`/`slice_id`/`next_slice_id` to `sowa_compact` (chosen); (2) plugin
  parses the framing markdown table or scans filesystem to infer the next
  slice (rejected: brittle markdown parsing, duplicates orchestration logic,
  violates the existing no-filesystem-gate-heuristics constraint).
- **Context transport:** (1) typed `sowa_compact` input fields stored in the
  pending record and used to build directive/prompt text (chosen); (2) only
  free-form directive text with no structured context (rejected: cannot build
  deterministic post-compaction prompt or validate missing context).
- **Gate shape:** (1) extend the existing `slice_pass` gate with required
  slice-transition fields (chosen); (2) introduce a new gate name or separate
  tool (rejected: duplicates policy evaluation and breaks the two-gate
  workflow contract without benefit).
- **Gating of the next-slice prompt:** (1) driven only by current
  `compaction.mode: "auto"` at post-compaction policy re-read;
  `execution.auto_start` remains `plan_ready`-only (chosen); (2) reuse
  `execution.auto_start` for next-slice brainstorming (rejected: conflates
  plan execution opt-in with brainstorming continuation and changes its
  documented meaning).
- **Directive validation:** require slice context in
  `buildCompactionDirective` for `slice_pass` so no `slice_pass` directive can
  silently omit the completion/next-slice message (chosen) versus allowing
  context-less `slice_pass` directives (rejected: repeats the original
  defect).
- **Owner-prompt race:** (1) keep the pending record in `finalizing` until
  policy resolution and delete it immediately before prompt injection so the
  prompt hook can cancel it (chosen); (2) preserve the existing race as
  out of scope (rejected: acceptance requires owner-prompt takeover to be
  fail-closed for the new automatic turn).

## Stage-Framing Next-Slice Determination

Immediately after `slice-verifier` returns `PASS`, when worktree isolation is
active, the orchestrator calls `sowa_slice_close` unconditionally. If close
fails, it stops and escalates to the owner; no compaction or `sowa_compact`
call happens in either transition branch. After a successful close (or when
isolation is inactive), the workflow reads
`docs/superpowers/stages/<stage-id>-framing.md` and its
`## 1. Slice Map, Balance & Waves` table to identify:

- `stage_id`: the `<stage-id>` portion of the framing file name;
- `slice_id`: the current slice row, for example `S1`;
- `next_slice_id`: the next slice row in the same stage's ordered Slice Map,
  for example `S2`.

Decision rule:

| Situation | `sowa_compact` call | Post-compaction prompt |
|---|---|---|
| Stage framing exists and Slice Map lists a next slice | Call `sowa_compact` with gate `slice_pass` and `stage_id`, `slice_id`, `next_slice_id` | Only in `auto` mode and only after correlated compaction completes |
| Stage framing exists and current slice is the last slice | Do not call; no compaction request | None |
| Slice was done without stage framing (no framing document) | Do not call; no compaction request | None |
| Framing document exists but Slice Map is missing/unparseable, the current slice row is missing, or duplicate/ambiguous rows prevent identifying exactly one current slice and one next slice | Do not call; no compaction request; report the blocker and escalate to the owner | None |

The `sowa_compact` tool validates that the framing file exists at
`docs/superpowers/stages/<stage_id>-framing.md` under the resolved repository
root, but does not parse the Slice Map or verify that `next_slice_id` follows
`slice_id`. That semantic determination remains in the workflow orchestrator
that reads the document; supplying a wrong id is a workflow error, not a
plugin inference problem.

## `sowa_compact` Tool

`sowa_compact` remains a direct tool (`options: { codemode: false }`,
`input` JSON Schema, `{ content }` `Tool.Result`) registered for every
repository shape.

### Input schema

- `gate`: required string enum `"plan_ready"` or `"slice_pass"`.
- `plan_path`: optional schema string, required for and used only by
  `plan_ready`; existing validation and behavior unchanged.
- `stage_id`: optional schema string, required for and used only by
  `slice_pass`.
- `slice_id`: optional schema string, required for and used only by
  `slice_pass`.
- `next_slice_id`: optional schema string, required for and used only by
  `slice_pass`.
- `required: ["gate"]`, `additionalProperties: false`; gate-specific required
  fields are enforced in the executor (same pattern as `plan_path`).

### Validation order and gate ownership

For `slice_pass`:

1. After input/gate validation and before session lookup, child-session
   detection, or policy resolution, require `stage_id`, `slice_id`, and
   `next_slice_id` as present non-empty strings matching
   `^[A-Za-z0-9][A-Za-z0-9._-]*$`; require `next_slice_id !== slice_id`; reject
   a present `plan_path` as an invalid field for `slice_pass`. Values are used
   verbatim (no trimming/normalization). Errors are actionable tool errors
   with no pending state.
2. Session ID lookup and child/subagent rejection run unchanged.
3. Session directory and policy resolution run unchanged. If session
   directory/policy/root resolution fails or falls back to manual, log the
   existing warning and return the manual directive with the validated
   transition context; record no pending state and do not attempt a framing
   file check without a resolved root.
4. When the repository root is available, validate that
   `docs/superpowers/stages/<stage_id>-framing.md` exists as a regular file
   contained within the resolved root using the same repository-relative
   containment/realpath rules as `plan_path` (share the validation helper;
   do not duplicate path rules). Missing/escaping/invalid framing file returns
   an actionable tool error with no pending state.
5. Only after validation succeeds: `manual`/`off` return their directive with
   transition context and no pending; `auto` checks host capabilities and
   either records the pending gate or falls back to the manual directive with
   transition context (warning logged, no pending).

For `plan_ready`: require `plan_path` and reject present `stage_id`,
`slice_id`, or `next_slice_id` as invalid fields for `plan_ready`; all other
validation, policy fallback, path checks, directives, and pending behavior
stay unchanged.

### Directive builder contract

`buildCompactionDirective({ mode, gate, autoStart, stageId, sliceId,
nextSliceId } = {})`:

- Existing `mode`/`gate` validation remains. For `slice_pass`, all three of
  `stageId`, `sliceId`, `nextSliceId` are required non-empty single-line
  strings; missing values throw an error. For `plan_ready` they are unused.
- Every `slice_pass` directive begins with the exact transition sentence:

  `Slice <sliceId> completed successfully in stage <stageId>; next is brainstorming and deep exploration of slice <nextSliceId>.`

- Mode-specific continuations:
  - `manual`: `Compaction mode is manual: stop the current turn now and tell the owner to compact context manually, then wait for the owner's next message.`
  - `off`: `Compaction mode is off: proceed without mentioning compaction; finish the gate report, end the turn, and wait for the owner's next message.`
  - `auto`: `Compaction mode is auto: SOWA will compact context automatically after this turn and then start a new turn to brainstorm and deeply explore next slice <nextSliceId>. Stop now: produce only the slice completion report, do not start brainstorming or any execution in this turn, and wait.`
- `plan_ready` directive text for manual/off/auto with `autoStart` false/true is
  unchanged.
- Capability fallback and policy/root fallback for `slice_pass` use the manual
  directive including the transition sentence.

The exported `NEXT_SLICE_BRAINSTORM_METADATA_SOURCE` constant is
`'sowa.next_slice_brainstorm'`. The exported `buildNextSlicePrompt({ stageId,
sliceId, nextSliceId } = {})` validates the three fields are non-empty strings
and returns exactly:

`SOWA: slice <sliceId> completed successfully in stage <stageId>. Begin brainstorming and deep exploration of next slice <nextSliceId> from docs/superpowers/stages/<stageId>-framing.md, following the SOWA workflow rules.`

The tool still never requests compaction or injects prompts itself; it only
validates, records pending intent, and returns the directive. Repeated calls
overwrite pending state as before; pending bounds and TTL are unchanged.

## Automatic Compaction and Next-Slice Brainstorming Flow

Pending records are held in memory per plugin runtime keyed by session ID.
Record fields and snapshot shape:

- Record stores `gate`, `planPath` (`plan_ready` only, else `null`),
  `stageId`/`sliceId`/`nextSliceId` (`slice_pass` only, else `null`), phase,
  generation token, creation timestamp, and request ID once known.
- `snapshot(record)` returns
  `{ phase, gate, planPath, stageId, sliceId, nextSliceId, requestId, correlated }`
  with `null` for fields not applicable to the record's gate. Existing
  snapshot tests are updated to the expanded shape; `plan_ready` behavior is
  otherwise unchanged.

1. `registerGate` for `slice_pass` requires non-empty `stageId`, `sliceId`, and
   `nextSliceId` and rejects missing context. `registerGate` for `plan_ready`
   keeps requiring `planPath`; fields for the other gate are stored as `null`.
2. Scheduling compaction is unchanged: after the gate turn's
   `session.execution.succeeded`, the controller re-reads the current policy and
   only in `auto` mode moves to `requesting` and calls
   `ctx.session.compact({ sessionID })`. Correlation through
   `session.compaction.started.data.inputID`, buffering of early started
   events, the tolerated wake-up `session.execution.started` in
   `requesting`/`awaiting_compaction`, and fail-closed handling of mismatches,
   coalescing, failures, interruptions, and owner prompts are unchanged.
3. On correlated `session.compaction.ended`, the controller moves the record
   to phase `finalizing` (keeping it in `pending` with a new generation token)
   and captures the generation token plus the record fields before re-reading
   current policy. While `finalizing`:
   - a duplicate `session.compaction.ended` is ignored and never injects;
   - any owner prompt (through the existing `prompt` session hook calling
     `cancelPending`), `session.execution.started`/`failed`/`interrupted`,
     `session.compaction.failed`, `cancelPending`, or plugin cleanup/dispose
     deletes/invalidates the record, so the asynchronous continuation below
     sees a stale generation and does not inject;
   - after policy resolution, if the record is no longer current or its phase
     is no longer `finalizing`, return without side effects;
   - a null/failed/rejected policy evaluation deletes/invalidates the record
     with a warning and never injects.
4. After policy resolution, the current policy decides:
   - `plan_ready`: unchanged. Only `compaction.mode: "auto"` and
     `execution.auto_start: true` inject one prompt with
     `buildAutoExecutePrompt(planPath)`, metadata
     `{ source: "sowa.auto_execute", gate: "plan_ready", plan_path }`,
     `delivery: "steer"`, and `resume: true`. Any other policy clears the
     record with no prompt.
   - `slice_pass`: only `compaction.mode: "auto"` with all stored slice fields
     injects one prompt. `execution.auto_start` is not consulted; both `false`
     and `true` behave the same for this gate. Any other policy clears the
     record with no prompt.
   - Before calling `ctx.session.prompt`, check `canAutomate()` and the gate
     context; if unavailable/invalid, warn, delete/invalidate the record, and
     return without retry. Otherwise delete/invalidate the record immediately
     before the prompt call (single-shot; the plugin's own prompt hook must not
     see pending state), then submit:
     `ctx.session.prompt({ sessionID, text: buildNextSlicePrompt({ stageId, sliceId, nextSliceId }), metadata: { source: "sowa.next_slice_brainstorm", gate: "slice_pass", stage_id, slice_id, next_slice_id }, delivery: "steer", resume: true })`.
   - Sync throw or promise rejection from `ctx.session.prompt` logs a warning,
     leaves pending cleared, and does not retry. The owner continues manually.
5. The injected prompt starts a new turn; the existing `context` hook
   re-injects the workflow bootstrap, and the model begins brainstorming and
   deep exploration of the next slice using the stage framing document as its
   hard input contract. The new brainstorming turn must not execute the next
   slice, start a slice worktree, or approve a spec/plan. Slice isolation starts
   only after the next slice's plan is approved, per the existing workflow
   rules.
6. With worktree isolation enabled, `sowa_slice_close` happens before
   `sowa_compact` in the slice-PASS turn; therefore compaction and the
   post-compaction prompt happen after the session has returned to the main
   checkout, not inside the closed slice worktree.

## Workflow Rules and Repository Contracts

- `rules/workflow.md` section 6 branches after `slice-verifier PASS`:
  - when worktree isolation is active, call `sowa_slice_close` first,
    unconditionally; if close fails, stop and escalate to the owner without
    scheduling compaction (in both next-slice and no-next-slice cases);
  - after successful close (or without isolation), determine from
    `docs/superpowers/stages/<stage-id>-framing.md` whether the current slice
    has a next slice in the same stage;
  - if there is no next slice (last slice of the stage), the slice was done
    without stage framing, or the framing Slice Map is ambiguous/unparseable:
    do not call `sowa_compact`; do not request compaction; report the completed
    slice (or the blocker and escalation for ambiguous framing), end the turn,
    and wait for the owner;
  - if there is a next slice, call `sowa_compact` with gate `slice_pass`,
    `stage_id`, `slice_id`, and `next_slice_id`; follow the returned directive
    for the slice completion report and the next step; end the turn and wait.
- The workflow text stays static and config-independent: it never mentions
  config field names (`compaction.mode`, `execution.auto_start`), and section 6
  does not mention the `manual`/`auto`/`off` mode names or automatic-prompt
  mechanics; it only says to follow the returned directive. Mode-specific
  automatic compaction and post-compaction prompt behavior is communicated
  solely through the `sowa_compact` directive and the injected prompt.
- `agents/slice-verifier.md` remains unchanged: the verifier stays read-only
  and does not decide or trigger post-slice compaction.
- `scripts/check-contracts.mjs` and `tests/compaction/contracts.test.mjs`
  enforce the updated workflow contract tokens (`stage_id`, `slice_id`,
  `next_slice_id`, and the `docs/superpowers/stages/` path) plus
  section-6 ordering: `sowa_slice_close` before `sowa_compact`, close failure
  without scheduling compaction, the no-next-slice branch without
  `sowa_compact`, and config/mode independence (no `compaction.mode` /
  `execution.auto_start` tokens in workflow text and no mode names in section
  6).
- `README.md` documents:
  - `slice_pass` requires `stage_id`, `slice_id`, and `next_slice_id` and is
    only invoked when the stage framing Slice Map lists a next slice;
  - no compaction request or prompt occurs for the last slice of a stage, a
    slice done without stage framing, or ambiguous stage framing;
  - `sowa_slice_close` runs unconditionally after `PASS` when isolation is
    active, before the next-slice branch, and close failure stops without
    scheduling compaction;
  - `auto` + `slice_pass` compacts after the turn and injects one prompt for
    next-slice brainstorming in a new turn; `execution.auto_start` applies only
    to `plan_ready`;
  - the next-slice turn only begins brainstorming/deep exploration and never
    starts plan execution or slice start directly;
  - live-host manual verification caveat remains.
- No changes to `.sowa/config.json` schema, defaults, validation, or the
  current repository configuration.

## Failure Handling Summary

| Situation | Behavior |
|---|---|
| Worktree isolation active, `sowa_slice_close` fails after `PASS` | Stop and escalate without calling `sowa_compact`; no compaction and no prompt in both next-slice and no-next-slice branches. |
| Last slice of stage, slice without stage framing, or ambiguous Slice Map | Workflow does not call `sowa_compact`; no compaction request, no pending state, no prompt; report completion (or blocker/escalation for ambiguity) and wait for owner. |
| `slice_pass` called with missing/invalid `stage_id`, `slice_id`, or `next_slice_id`, or wrong charset/equal ids | Actionable tool error before session/policy work; no pending state; no compaction or prompt. |
| `plan_path` passed with `slice_pass`, or stage fields passed with `plan_ready` | Actionable tool error; no pending state. |
| Stage framing file missing, not a regular file, outside root, or symlink escaping root (root available) | Actionable tool error; no pending state; no compaction or prompt. |
| Policy/root resolution fails/falls back; session directory lookup fails | Warning logged; manual directive with transition context for `slice_pass`; no pending state; no framing-file check when no root; owner drives next step. |
| Host lacks automation capabilities or subscription start fails | Warning logged; manual directive with transition context; no pending state; no automatic action. |
| `manual` / `off` modes with next slice | Directive includes transition sentence; no pending state, no compaction request, no prompt. |
| `auto` mode, next slice, turn fails/interrupted before `execution.succeeded` | Pending cleared; no compaction request, no prompt. |
| Compaction event mismatch, coalescing, duplicate started, uncorrelated ended/failed, owner prompt before `finalizing` | Fail closed as today; pending cleared; no prompt; warning logged where applicable. |
| Owner prompt admitted while record is `finalizing` (async policy read in flight) | Prompt hook cancels/invalidates record; late policy resolution sees stale generation and injects nothing. |
| Duplicate `session.compaction.ended` while record is `finalizing` | Ignored; no second injection. |
| Policy read fails/rejects while `finalizing` | Record cleared/invalidated with warning; no prompt. |
| Policy changed to non-auto before completion decision | Record cleared; no prompt. |
| `slice_pass` compaction ends with `execution.auto_start` either `false` or `true` | `auto` mode injects one next-slice brainstorming prompt; `execution.auto_start` is ignored for this gate. |
| Automatic prompt capability unavailable or `ctx.session.prompt` throws/rejects | Warning logged; pending cleared; no retry; owner continues manually. |
| Plugin unload/restart or subscription deactivation while pending/finalizing | Cleanup aborts subscription and clears/invalidates pending; no automatic action after restart. |
| `plan_ready` behavior | Unchanged for valid input in all modes, including `execution.auto_start`; snapshot shape expanded with null slice fields. |

## Acceptance Criteria

1. `rules/workflow.md` section 6: when worktree isolation is active,
   `sowa_slice_close` is called unconditionally after `slice-verifier PASS`
   before the next-slice branch; close failure stops/escalates without
   scheduling compaction in both branches; next slice in the current stage from
   `docs/superpowers/stages/<stage-id>-framing.md` calls `sowa_compact` with
   gate `slice_pass`, `stage_id`, `slice_id`, and `next_slice_id`; last slice,
   no stage framing, or ambiguous Slice Map never calls `sowa_compact`; the
   section remains config/mode-independent (no config field names or
   `manual`/`auto`/`off` names) and tells the model to follow the returned
   directive.
2. `sowa_compact` keeps its direct V2 tool contract and valid `plan_ready`
   behavior, adds `stage_id`, `slice_id`, `next_slice_id` for `slice_pass`
   with the exact charset/distinctness validation and cross-gate field
   rejection; missing/invalid ids fail before session/policy work with no
   pending; when root is available, `docs/superpowers/stages/<stage_id>-framing.md`
   must exist as a contained regular file using shared repository-relative
   rules; policy/root fallback returns the manual directive with validated
   transition context and no pending.
3. `buildCompactionDirective({ mode, gate, autoStart, stageId, sliceId,
   nextSliceId })` requires slice context for `slice_pass` and emits the exact
   transition sentence in every mode: manual asks the owner to compact manually
   and wait, off omits compaction mention and waits, auto announces automatic
   compaction and a new next-slice brainstorming turn and forbids starting
   brainstorming/execution in the current turn; `plan_ready` directive text is
   unchanged.
4. Pending `slice_pass` records store and snapshot `stageId`, `sliceId`,
   `nextSliceId`; `registerGate` rejects missing slice context for `slice_pass`;
   snapshots always include `planPath`, `stageId`, `sliceId`, `nextSliceId`
   (`null` when not applicable) and existing exact-snapshot tests are updated;
   valid `plan_ready` records/directives/prompt behavior remain unchanged.
5. In `compaction.mode: "auto"`, a correlated completed `slice_pass` compaction
   clears pending and injects exactly one prompt via `ctx.session.prompt` with
   the exact `buildNextSlicePrompt` text, metadata
   `{ source: "sowa.next_slice_brainstorm", gate: "slice_pass", stage_id, slice_id, next_slice_id }`,
   `delivery: "steer"`, and `resume: true`, independently of
   `execution.auto_start`; the prompt starts the next brainstorming/deep-
   exploration turn with workflow bootstrap re-injected by the existing context
   hook, without starting plan execution or slice isolation.
6. Manual/off modes, non-auto policy at scheduling or completion, unavailable
   host capabilities, uncorrelated/mismatched/failed compaction, pre-existing
   owner prompt takeover, owner prompt during `finalizing` async policy read,
   duplicate ended during `finalizing`, failed/rejected policy read,
   cancellation/cleanup, and prompt rejection all fail closed with no automatic
   prompt and no retry; existing correlation and fail-closed behavior for both
   gates is preserved.
7. Isolation close ordering and behavior are preserved in every branch,
   including no-next-slice; the post-compaction next-slice prompt runs in the
   main checkout after close.
8. Tests cover the workflow branch, tool schema/validation order and fallback,
   directives for all modes, controller `finalizing` race and every fail-closed
   path above; existing contract documentation and tests are updated to the
   new contract; `npm run check` and `npm test` pass; valid `plan_ready`
   behavior and existing slice/tool/compaction regression tests remain green;
   no new dependencies or config schema changes.
9. Live OpenCode V2 host behavior for the new tool fields, correlated
   `slice_pass` compaction prompt injection, and the new-turn workflow
   bootstrap remains subject to manual live verification; if unavailable during
   slice verification it is recorded as an explicit expected `Not verified`
   item approved by the owner rather than `PASS`.
