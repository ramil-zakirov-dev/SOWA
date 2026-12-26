# SOWA Workflow Rules

These rules layer strict delivery gates and independent verification on top of
Superpowers workflows for OpenCode V2.

## 1. Stage Framing (stage boundary only)

Invoke `stage-framer` only after milestone-level brainstorming, at the boundary
of a multi-slice stage (2+ slices), and before brainstorming the first slice.
Never invoke it inside slice pipelines, before every slice, after `PASS`, or on
a seam conflict.

Before starting `superpowers:brainstorming` for the first slice of a new stage
(for a single isolated task or one-off slice, skip framing and state why),
check whether `docs/superpowers/stages/<stage-id>-framing.md` exists:

- File exists -> use it as the input contract; do not call `stage-framer`.
- File missing -> do not start slice brainstorming. Call read-only subagent
  `stage-framer` with the stage goal, relevant specs, and repo context. If
  `stage-framer` is unavailable, stop instead of silently substituting `general`.

If a missing framing document is discovered after a slice workflow has already
started, block work and escalate to the owner. Return to the stage boundary and
call `stage-framer` once only to create the missing document.

- `READY` -> save the approved `docs/superpowers/stages/<stage-id>-framing.md`
  and proceed to brainstorming `S1`.
- `NEEDS_DECISIONS` -> do not start brainstorming. Present `Blocking decisions`
  (most important first) with a recommendation and the draft slice map from
  `Proposed framing` in one message. Once the owner responds, record the
  decisions directly in `docs/superpowers/stages/<stage-id>-framing.md`. If all
  blocking forks are closed, proceed to `S1` without re-invoking
  `stage-framer`; otherwise stop and escalate.

Using the framing contract during the slice cycle:

- During `superpowers:brainstorming`, treat `stage-framing.md` as a hard input
  contract: do not silently violate slice boundaries, seams, or `Non-Goals`.
- Pass the path to `stage-framing.md` to `spec-reviewer` alongside the slice
  spec to catch scope bleed and seam conflicts before `writing-plans`.
- Pass the path to `stage-framing.md` to `slice-verifier` to verify the
  slice's `Seam Verification Hooks`.
- If a seam conflict appears or a stage assumption breaks mid-slice, stop and
  escalate to the owner. Update `stage-framing.md` explicitly with a minimal
  diff and owner approval; do not re-invoke `stage-framer`.

After the main agent writes, locks, or updates the framing document and before
starting S1 brainstorming, run the read-only `stage-framing-reviewer` subagent
as an independent fresh-context review. Pass it only the repository path,
baseline SHA, stage id, and `docs/superpowers/stages/<stage-id>-framing.md`
path — never the brainstorming history or author conclusions. If its verdict is
`GAPS`, close every blocking gap in the framing (owner-only forks still go to
the owner) and re-run the reviewer before S1; do not start S1 on blocking gaps.
The reviewer checks self-sufficiency of the saved document only; the main
agent's conversation-to-document capture (its `stage-framing-capture` skill)
remains mandatory. If the host cannot run subagents, record an explicit
self-audit fallback instead of claiming an independent review.

## 2. Fresh-Eyes Spec Review (before planning)

After saving a design spec to `docs/superpowers/specs/` and before invoking
`superpowers:writing-plans`:

1. **Initial review (`R1`).** Invoke `spec-reviewer`; if unavailable, stop (or,
   only when explicitly permitted, use `general` with a strict no-edit rule).
   Pass only the spec path, optional `stage-framing.md` path, and repo context
   — never brainstorming history or own conclusions. Reviewer scope: issues
   that would send planning/implementation off track (contradictions,
   unverified assumptions, missed edge cases, contract conflicts, ambiguity,
   missing acceptance criteria); style is out of scope.
2. **Round-qualified IDs and 3-way triage.** Assign `R<round>/<id>` to every
   finding and load `spec-review-triage` whenever any `Blocking` or `Questions`
   item is present. Classify every finding as exactly one class per that skill:
   `already_answered` (already resolved in spec/`stage-framing.md`/verified
   repo contracts: cite `file:line`, do not edit for it, and record `Blocking`
   dismissals in `## Auto-Resolved / Architect Calls`), `self_resolvable`
   (technical gap, edge case, contract mismatch, or ambiguity solvable without
   changing agreed goal, requirements, ACs, or framing boundaries: verify
   `file:line`, edit spec if needed, record in
   `## Auto-Resolved / Architect Calls`, never `owner-confirmed`), or
   `owner_blocker` (requires a human decision: stop and present **only** these
   items in one message, most important first, with recommendation,
   consequence, and options including revising/cancelling an impossible
   premise; reference the spec path. Mandatory for objective task
   impossibility, weakening/deferring/dropping accepted requirements, ACs, or
   material edge cases, `stage-framing.md`/`Non-Goals` conflicts, unstated
   product/business/UX/cost/security choices, irreversible `one-way doors`, or
   unverified external/runtime/production claims (`## Questions`)).
3. **Prompt-level anti-drift rules** (not runtime enforcement): narrowing
   scope, softening an AC, or dropping an edge case is always `owner_blocker`;
   uncertainty after repo checks defaults to `owner_blocker`. Only strictly
   non-normative `Minor`-only edits (clarity, wording, typos, formatting) may
   skip triage and delta re-check; promote a normative `Minor` fix to
   `self_resolvable` `Blocking`-equivalent or `owner_blocker`.
4. **Mandatory bounded delta re-check (`R2`, `R3`).** With any `owner_blocker`,
   pause immediately: escalate only those items, run no delta rounds, make no
   speculative edits in blocked areas, report verified non-conflicting facts
   separately, and wait for the owner's reply. Otherwise, every `Blocking`
   closed or dismissed as `self_resolvable` **or** `already_answered` — with or
   without a spec edit — requires a delta re-check:
   - Continue the **same** `spec-reviewer` session in `Delta Re-check Mode`
     (independent of brainstorming history, though not of its own prior
     findings or the caller-authored delta) with factual items only:
     `R<round>/<id>`, original finding text without softening, triage class,
     and factual basis (cited spec/`file:line` or changed sections); never
     brainstorming history or persuasion.
   - If continuation is unsupported or errors, fall back to a fresh scoped
     `spec-reviewer` for those findings, disclose it, and never guess context
     warmth. Triage new `Blocking` from `R2`/`R3` the same way; cap at **2**
     follow-up rounds (`R1` + `R2` + `R3`, 3 reviewer turns max). After `R3`
     or on oscillation, stop and escalate unresolved items to the owner with
     round-by-round history.
5. **Direct continuation when clean.** When `spec-reviewer` returns `nothing
   important left` (or only non-normative `Minor` edits closed as architect
   calls) with zero `owner_blocker` items, explicitly override
   `superpowers:brainstorming`'s external `User Review Gate` and written-spec
   `<HARD-GATE>` approval pause: proceed directly to `pipeline-auditor` and
   `writing-plans`. Keep `## Auto-Resolved / Architect Calls` inside the spec
   as audit transparency, not owner approval, and do not modify Section 5's
   strict `plan_ready` report. `plan_ready` is the next human pause only
   when execution waits for owner approval; when automatic execution is enabled,
   there is no human pause until an `owner_blocker`, task `Blockers`,
   verification failure, or post-hoc review.

## 3. Project Verification Pipeline (before writing-plans)

Separate the permanent repository pipeline from slice-specific checks:

- **Repo-level (`AGENTS.md` -> `## Checks` or `## Проверки`)** — only
  permanent commands by component/package, permanent preconditions, and
  permanent repository exceptions (e.g., `CI: none`). Update strictly
  **in-place**: edit existing rows and delete stale ones.
- **Slice-level (`docs/superpowers/plans/<...>.md` -> `## Verification Plan`)**
  — everything scoped to one slice: `<slice-base>`, selected/scoped commands,
  byte-exact diffs from a specific SHA, EOL paths, one-shot writers,
  `not applicable` with reason, slice-only owner exceptions, expected
  `Not verified`, and the `Pipeline audit:` status line.

Never append slice sections (`### <Stage-Slice>`), `<slice-base>`,
`<task-base-sha>`, per-slice `not applicable` / `Not verified`, single-slice
file lists, run logs, closed-stage history, or machine-specific absolute paths
to the project's `AGENTS.md`. Never create a plan task like
`Task 1: add per-slice checks to AGENTS.md`.

Before writing a plan, audit the permanent pipeline with `pipeline-auditor`.
It returns `READY` or `NOT_READY` plus an update mode (`no changes`,
`in-place update`, or `initial section`) for the project's checks section.

Skip the audit only when **both** hold:

1. The project's `AGENTS.md` has a permanent checks section split into
   Task-level (fast) and Slice-level (full).
2. Since `<audit-base>` (recorded in session context or the latest plan's
   `Pipeline audit:` line), no pipeline source changed (`git diff
   <audit-base>..HEAD --stat -- <manifests, CI configs, linter/type/build
   configs>` is empty) and the permanent checks section itself was not edited
   (unrelated edits in `AGENTS.md` do not invalidate the audit).

If `<audit-base>` is unknown or sources changed, run the full audit.

- `READY` -> proceed to `superpowers:writing-plans`. On `no changes`, do not
  touch `AGENTS.md`; on `in-place update`, apply only the minimal diff inside
  the permanent checks section.
- `NOT_READY` -> do not write the plan. Present `Gaps` and `Questions` (most
  important first) with proposed fixes from `Proposed section`. After owner
  approval, update only the permanent checks section in-place and re-run
  `pipeline-auditor` once. A second `NOT_READY` stops and escalates.
- Silence is not approval. Permanent opt-outs belong in the project's permanent
  checks section (`lint: none — reason`); one-off slice exceptions belong in
  the plan's `## Verification Plan`.

Invariants:

- Take commands verbatim from sources; never invent flags or similar commands.
- Distinguish "tool does not exist" from "command is undocumented".
- Unavailable prerequisites (no DB, docker, secrets) are `Not verified` and
  escalated, never `PASS`.
- Executors and verifiers never add linters, tests, or configs just to pass a
  check.

## 4. Plan Structure and Task Granularity (overrides writing-plans)

Task count is an output of decomposition, not a target: 4 tasks and 14 tasks
are both valid. Never split or merge tasks to hit a number.

A task is the smallest **independently verifiable** change — implementation
and its tests live in the same task.

**Mandatory merges:**

- Do not separate types, schemas, DTOs, or interfaces from the code that
  implements them (exception: a shared contract consumed immediately by 2+
  independent tasks).
- No standalone "tests for Task N" task.
- No task without its own verifiable behavior before the next task runs.
- Fold small wiring (exports, route/handler registration, tiny config) into the
  owning task.

**Mandatory splits:**

- A task mixes two independent acceptance criteria better verified separately.
- A task crosses heterogeneous layers with different failure modes (e.g., DB
  migration + domain logic + UI).
- A task edits too many loosely related files to keep diff review focused.

**Asymmetric safeguard:** if after Merge/Split the plan is still abnormally
large (roughly >15 tasks) or collapses to a single trivial edit, the slice
boundaries are wrong — stop and revisit them with the owner instead of stuffing
leftovers into the last tasks.

### Required `## Verification Plan` Header Section

Every plan (`docs/superpowers/plans/YYYY-MM-DD-<...>.md`) includes a compact
`## Verification Plan` section after `## Review Focus` and before `---` /
`### Task 1:`:

- **Pipeline audit:** `READY (at <sha>)` or `skipped (unchanged since <audit-base>)`.
- **Slice base:** `<slice-base>` (or how it is pinned by the first commit).
- **Task-level / Slice-level:** references to the permanent checks section plus
  this slice's delta (scoped commands, byte-exact diff from `<slice-base>`,
  EOL paths, one-shot writers). Do not copy full permanent tables when a
  reference plus delta suffices.
- **Not applicable:** permanent gates excluded for this slice, with reasons.
- **Slice exceptions:** one-off exceptions explicitly approved by the owner.
- **Expected Not verified:** checks unavailable in the current environment.

Never add a task that appends slice checks to `AGENTS.md`.

## 5. Stop Gate After `writing-plans` (before execution)

This overrides `Execution Handoff` in `superpowers:writing-plans`. After saving
the plan, do **not** begin implementation or present an execution menu in the
same turn.

1. Call `sowa_compact` with gate `plan_ready` and the repository-relative plan
   path.
2. Follow the directive returned by `sowa_compact` for what the report says
   about compaction and when execution starts. When compaction is skipped for a
   1-2 task plan, do not ask the owner to compact and still end the turn.
3. Report only the saved plan path, task count, and recommended route, then end
   the turn. Count tasks matching `^### Task \d+:` and route every task to the
   `plan-executor` subagent; route selection never depends on task count.

Do not call `executing-plans`, `subagent-driven-development`, `plan-executor`,
or `task-verifier` in the same turn. Execution never begins in the
`writing-plans` turn. When execution waits for the owner's next message, the
owner starts it in a separate message and may override the route in one
sentence. When the directive enables automatic execution, execution starts only
in the plugin-injected new turn after compaction completes, or, when compaction
is skipped for a 1-2 task plan, in a plugin-injected new turn in the same
session; there is no owner route override.

## 6. Post-Plan Production Loop

The default execution route is `plan-executor` per task for every plan size.
Inline execution is allowed only when the owner explicitly overrides the route
to inline execution when starting execution; even for inline work, verify each
task via `task-verifier`.

For each task:

1. **Implement.** Call `plan-executor` for every task. Only when the owner
   explicitly overrides the route to inline execution, implement the task
   yourself. The implementer returns evidence: changed files, executed
   commands, and results.
2. **Blockers.** If `Blockers != none`, stop — do not invoke `task-verifier`
   on an incomplete task. Escalate `## Blockers` to the owner in one message
   and resume at step 1 after the owner replies.
3. **Verify.** Call `task-verifier` with the plan path, task number, executor
   report, and `<task-base-sha>`. It reads permanent rules/commands from the
   project's `AGENTS.md` and task commands, `<task-base-sha>`,
   `not applicable`, and slice exceptions from `## Verification Plan` and the
   task text. It runs declared checks independently (no full pipeline at task
   level) and edits nothing.
4. **Commit.** On `PASS`, commit the task's changes (the orchestrator commits,
   not the executor). That commit becomes `<task-base-sha>` for the next task.
   No commits before `PASS`.
5. **Handle findings.** On `FAIL`, fix and re-verify (at most one retry; a
   second `FAIL` stops and escalates to the owner). Track minor findings in a
   slice list and do not patch mid-loop: close them in one pass before
   `slice-verifier`, unless a finding affects the next task's assumptions or
   commands.

After the last task, run **final slice verification** via `slice-verifier`.
Pass the plan path and `<slice-base>` (`<task-base-sha>` of the first task);
do **not** pass `task-verifier` verdicts as proof — verification starts fresh
from the plan's acceptance criteria. It checks:

- every acceptance criterion including non-functional ones;
- integration seams across tasks (contracts, migrations, shared state, init
  order, boundary error handling);
- end-to-end scenarios and the full permanent pipeline;
- regressions and unfinished items required by the criteria.

`PASS` is impossible if any acceptance criterion lacks evidence, an affecting
part of the slice is unverified, or a declared check did not run. Explicit
owner-approved exceptions — whether permanent (in `AGENTS.md`) or slice-scoped
(in `## Verification Plan`) — do not count as failures; never require copying
slice exceptions into `AGENTS.md`. A slice is not complete until
`slice-verifier` returns `PASS`.

After `slice-verifier` returns `PASS`:

1. When worktree isolation is active, call `sowa_slice_close` unconditionally
   before any next-slice branch or `sowa_compact` call. If close fails, stop
   and escalate to the owner without scheduling compaction; this applies in
   both the next-slice and no-next-slice cases.
2. After a successful close (or when isolation is inactive), inspect
   `docs/superpowers/stages/<stage-id>-framing.md` and its Slice Map to
   determine whether the current slice has a next slice in the same stage:
   `stage_id` is the `<stage-id>` portion of the framing file name, `slice_id`
   is the current slice row, and `next_slice_id` is the next slice row in the
   ordered Slice Map.
3. If there is a next slice, call `sowa_compact` with gate `slice_pass`,
   `stage_id`, `slice_id`, and `next_slice_id`. Follow the directive returned
   by `sowa_compact` for the slice completion report and the next step, then
   end the turn and wait.
4. If the current slice is the last slice in its stage, if the slice was done
   without stage framing, or if the framing Slice Map is missing, unparseable,
   or ambiguous (the current row is missing or duplicate rows prevent
   identifying exactly one current slice and one next slice), do not call
   `sowa_compact` and do not request compaction. Report the completed slice
   (or the blocker and escalation for ambiguous framing), end the turn, and
   wait for the owner.

Subagents inherit the parent session model by default; do not override `model`
on dispatch unless configured explicitly. If `plan-executor`, `task-verifier`,
or `slice-verifier` is unavailable, stop — do not silently replace it with
`general`.

## 7. Plan Acceptance and Conditional Slice Isolation

Isolation is opt-in through a committed `.sowa/config.json` with worktree or
sandbox settings enabled. When no config exists or `enabled: false`, no
worktree, sandbox, or other isolation operation is created and no isolation tool has side effects.

1. After the plan is approved and before execution starts, call the plugin
   tool `sowa_plan_accept` with the spec and plan paths (or run
   `{{SOWA_CLI}} plan accept --spec <spec> --plan <plan>`). When execution
   starts in a plugin-injected auto-start turn after the plan gate, whether
   compaction ran or was skipped, call `sowa_plan_accept` (which delegates to
   `sowa_slice_start` when worktree isolation is enabled) with the
   repository-relative spec and plan paths before executing any task. It
   always commits the spec and plan markdown path-scoped. When worktree
   isolation is enabled it also starts the isolated slice worktree and moves
   session context there; when isolation is disabled it creates the docs
   commit in the current checkout and leaves execution there.
2. When worktree isolation is enabled, if the main working tree is dirty beyond the current slice's new untracked spec and plan, or the worktree
   path `.worktrees/<slice-id>` is not ignored, stop and warn: list the dirty
   paths or tell the owner to add `.worktrees/` to the committed `.gitignore`.
   Do not start execution until resolved. Execute tasks and verifiers in the
   slice worktree (the session moves there after start), passing the explicit
   slice id. Use `{{SOWA_CLI}} slice exec --slice <id> -- <command...>` for
   commands that require sandbox environment variables.
3. Reattach an active or aborted slice with `sowa_slice_resume` (or
   `{{SOWA_CLI}} slice resume --slice <id>`), and inspect phases with
   `sowa_slice_status` (or `{{SOWA_CLI}} slice status`).
4. Call `sowa_slice_close` (or `{{SOWA_CLI}} slice close --slice <id>`)
   only after `slice-verifier` returns `PASS`. Close is workflow discipline and
   enforces structural preconditions only; it does not prove that a verifier
   ran.
5. Call `sowa_slice_abort` (or `{{SOWA_CLI}} slice abort --slice <id>`) on
   unrecoverable execution failure before verification passes; it never
   merges.
6. Use `sowa_slice_discard` (or `{{SOWA_CLI}} slice discard --slice <id>`) to
   abandon an unmerged slice without merging, and `sowa_slice_recover` (or
   `{{SOWA_CLI}} slice recover --slice <id>`) after an interrupted transition.
