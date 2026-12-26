# Spec Review Triage and Same-Session Delta Re-Check Design

## Context and Intent

SOWA's delivery workflow removes most manual supervision after planning, but
one recurring interruption remains immediately after `spec-reviewer` returns
findings on a design spec.

In `rules/workflow.md` (`## 2. Fresh-Eyes Spec Review (before planning)`),
step 3 currently mandates:

> `blocking -> present to the owner in one message, most important first.`

Because `agents/spec-reviewer.md` places any design-changing finding
(missed edge cases, contract mismatches, ambiguities, unverified premises) in
`## Blocking`, the main agent routinely stops and presents options to the
owner even when the issue is purely technical and already has a clear answer
under the agreed brainstorming goal, `stage-framing.md`, and repository
contracts. In practice, the owner repeatedly sends the same manual pushback
prompt asking whether the picture is complete, whether the agent is confident
in its recommendation, and whether any blocker genuinely requires a human —
after which the agent finishes checking the repo, resolves the technical
findings, updates the spec, and proceeds.

A second gap compounds this: `rules/workflow.md` defines no re-check step
after spec edits or dismissals, and spawning a brand-new `spec-reviewer`
subagent from scratch wastes substantial tokens re-reading the entire
repository and untouched spec sections. Continuing the existing
`spec-reviewer` subagent session with a factual delta keeps the review
**independent of brainstorming history** while avoiding redundant reads,
accepting the explicit trade-off that the same session is no longer
independent of its own earlier findings or of the caller-authored delta.

This is a single isolated slice (no stage framing required). Human ownership
of brainstorming before `spec-reviewer` is intentionally unchanged; automation
applies strictly after `spec-reviewer` returns findings.

## Goals

- Replace the blanket `blocking -> present to the owner` rule in
  `rules/workflow.md` Section 2 with a 3-way triage (`already_answered`,
  `self_resolvable`, `owner_blocker`) so technical, goal-derived findings are
  resolved autonomously while genuine human forks still escalate immediately.
- Prevent silent scope/requirement drift and unverified self-dismissals:
  - forbid weakening or dropping accepted requirements, acceptance criteria,
    or edge cases to close a finding;
  - require a delta re-check round for **every** `Blocking` finding closed or
    dismissed as `self_resolvable` **or** `already_answered` (whether or not
    the spec text was edited);
  - forbid normative behavior changes in unverified `Minor`-only edits;
  - record every autonomous resolution in a compact audit trail inside the
    spec (`## Auto-Resolved / Architect Calls`).
- Add a bounded same-session delta re-check loop (max 2 follow-up rounds,
  using round-qualified IDs `R1/B1`, `R2/B1`, etc.): continue the existing
  `spec-reviewer` subagent session with factual pointers including each
  closed/dismissed finding's original text and triage classification so the
  reviewer re-evaluates the closure decision itself, not just the presence of
  an edit. Fall back to a scoped fresh `spec-reviewer` call whenever session
  continuation is unsupported or returns an error.
- Update `agents/spec-reviewer.md` with a compact `Delta Re-check Mode` while
  preserving its exact three required report headings (`## Blocking`,
  `## Minor`, `## Questions`).
- Explicitly clarify the post-brainstorm owner review window when zero
  `owner_blocker` items remain: override `superpowers:brainstorming`'s
  external `User Review Gate` / written-spec `<HARD-GATE>` approval clause in
  `rules/workflow.md`, proceeding straight to `pipeline-auditor` and
  `writing-plans`. When `execution.auto_start: false`, the next human pause is
  `plan_ready`; when `execution.auto_start: true`, there is no human pause
  after a clean `spec-reviewer` run until execution stops on `owner_blocker`,
  `Blockers`, verification failure, or post-hoc review. The
  `## Auto-Resolved / Architect Calls` trail lives inside the spec as
  transparency for auditing, not owner approval.
- Bundle the triage checklist, examples, audit-trail format, delta follow-up
  template, and escalation format in a new self-contained skill
  `skills/spec-review-triage/SKILL.md`, keeping the always-injected
  `rules/workflow.md` bootstrap compact.
- Enforce the new contracts in `scripts/check-contracts.mjs`, update affected
  tests (including tests asserting the bundled skill count), and document the
  skill and live-host `Not verified` boundary in `README.md`.

## Non-Goals

- No changes to the pre-spec brainstorming phase; the human remains the sole
  decision-maker for brainstorming questions before `spec-reviewer` runs.
- No new subagent definition (reuse `spec-reviewer`).
- No new runtime hook parsing assistant prose (e.g., on
  `session.execution.succeeded`), no new direct tool, no changes to `index.js`,
  and no new `.sowa/config.json` section.
- No modification to `agents/spec-reviewer.md`'s required output headings
  (`## Blocking`, `## Minor`, `## Questions`).
- No bypass of `pipeline-auditor`, `## Verification Plan`, or the `plan_ready`
  stop gate (`sowa_compact`).
- No new telemetry code, registry, or persistent metrics file for triage
  effectiveness.
- No automated live OpenCode V2 host verification of subagent session
  continuation or skill loading; those remain manual (`Not verified`).

## Verified Baseline and Repository Facts

Verified repository baseline: `df4b70651f0d1ccc7ddffb530895b4d46e2729f6`
(pre-spec commit; the spec itself was first committed at `67b80cb` before
this revision):

- `rules/workflow.md` Section 2 (`## 2. Fresh-Eyes Spec Review (before planning)`)
  currently directs the main agent to escalate all `blocking` findings to the
  owner without distinguishing technical/goal-derived fixes from genuine
  owner forks, and defines no re-check loop after edits or dismissals.
- `rules/workflow.md` Section 5 already establishes the convention for
  overriding external Superpowers gates (`This overrides Execution Handoff in
  superpowers:writing-plans.`).
- External `superpowers:brainstorming` skill (not in this repository; verified
  in installed Superpowers `brainstorming/SKILL.md`): defines `<HARD-GATE>`
  requiring human review/approval of the written spec on the architectural
  path, and `**User Review Gate:**` asking the user to review the written
  spec before invoking `writing-plans`.
- `agents/spec-reviewer.md` is read-only (no shell, `.env` denied) and returns
  `## Blocking`, `## Minor`, and `## Questions` (or `nothing important left`).
- `skills/` contains two bundled skills (`sowa-config` and
  `stage-framing-capture`). `index.js` discovers and loads every immediate
  subdirectory containing `SKILL.md` in sorted `id` order automatically — no
  changes to `index.js` are required to register a third skill.
- `scripts/check-contracts.mjs` validates:
  - `EXPECTED_AGENTS['spec-reviewer']` headings:
    `['## Blocking', '## Minor', '## Questions']`;
  - `SKILL_CONTRACTS` keys (which drive `EXPECTED_SKILLS` and CLI output
    `sowa check-contracts: ok (7 agents, <N> skills, workflow.md)`);
  - `WORKFLOW_CONTRACT_TOKENS`, `WORKFLOW_COMPACTION_TOKENS`,
    `WORKFLOW_ISOLATION_TOKENS`, and hygiene checks across `agents/`,
    `rules/workflow.md`, and `skills/`.
- Existing tests that assert exact bundled skill count `2` or list the two
  skill IDs:
  - `tests/skills/contracts.test.mjs` (line 61: `2 skills` CLI output check,
    plus skill-contract unit tests);
  - `tests/skills/plugin-skill.test.mjs` (lines 674-677 and 714-717:
    `skills.length === 2` and `['sowa-config', 'stage-framing-capture']`);
  - `tests/commands/init-command.test.mjs` (lines 535-538, 650, 665:
    `h.skills.length === 2` and `['sowa-config', 'stage-framing-capture']`).
- `README.md` documents bundled skills under
  `## Configuring a Project with the sowa-config Skill` (alongside
  `### stage-framing-capture`).
- Value-over-ceremony check:
  - Verified premise: `rules/workflow.md` explicitly forces escalation of all
    `Blocking` items; `agents/spec-reviewer.md` has no delta re-check mode.
  - Observable delta: technical `Blocking` items close autonomously with
    same-session `spec-reviewer` re-evaluation and an explicit audit trail,
    removing repetitive owner pushback turns and full-repo re-review token cost.
  - Cost of skipping: owners keep manually triaging technical findings or
    paying for full fresh `spec-reviewer` passes after every small spec edit.
  - Limitation acknowledged: anti-drift rules, triage classification, and the
    restriction against normative `Minor`-only edits are **prompt-level
    contracts** guarded by wording/token tests, not runtime enforcement;
    contract tests verify wording presence, not LLM triage quality (behavioral
    effectiveness requires manual observation on the next real slice — see
    Verification Plan).

## Design

### 1. Three-Way Triage Contract (`rules/workflow.md` + `skills/spec-review-triage/SKILL.md`)

When `spec-reviewer` returns findings, assign round-qualified IDs to every
finding before triaging: `R<round>/<id>` (for example `R1/B1`, `R1/M2`,
`R2/B1`), where `R1` is the initial review pass and `R2`/`R3` are the at most
two follow-up delta rounds. This prevents ambiguity when `spec-reviewer`
reuses `[B1]` across rounds.

Load `spec-review-triage` whenever any `Blocking` or `Questions` item is
present (strictly non-normative `Minor`-only edits may be applied directly as
architect calls without loading the full skill). Classify every item into
exactly one category:

1. **`already_answered`** — already resolved in the current spec text,
   `stage-framing.md`, or verified repository contracts (`file:line`).
   Action: do not edit for this item; record the short reference. **If the
   item was in `## Blocking`, it still triggers a mandatory delta re-check
   round** so the reviewer re-evaluates the dismissal rather than letting the
   spec author unilaterally dismiss its own blocker. This is an intentional
   safety-over-tokens trade-off: an extra short reviewer turn even on obvious
   verbatim hits is accepted in exchange for lowering the risk of
   self-rationalized dismissals.
2. **`self_resolvable`** — a technical/engineering gap, missed edge case,
   contract mismatch, ambiguity, or minor fix that can be resolved cleanly
   without changing the agreed goal, requirements, acceptance criteria, or
   `stage-framing.md` boundaries. Includes technical items placed under
   `## Blocking` by `spec-reviewer`.
   Action: verify relevant repository facts (`file:line`), update the spec in
   place (if an edit is needed), and append a concise entry to
   `## Auto-Resolved / Architect Calls` in the spec (round-qualified ID,
   chosen option, rejected option, rationale, and `file:line` / framing
   premise). **If the item was in `## Blocking`, it triggers a mandatory delta
   re-check round whether or not spec text was edited.**
3. **`owner_blocker`** — requires a human decision. Mandatory trigger when an
   item involves any of:
   - objective contradiction or impossibility in the stated task/premise (the
     goal cannot be satisfied without changing or cancelling a condition);
   - weakening, deferring, or dropping an accepted requirement, acceptance
     criterion, or material edge case;
   - conflict with `stage-framing.md`, slice boundaries, seams, or `Non-Goals`;
   - product, business, UX, cost, billing, or security/privacy choice not
     determined by brainstorming or repository invariants;
   - irreversible `one-way door` (breaking public API/wire/data format,
     destructive migration, external commitment);
   - unverified external, runtime, or production claim (`## Questions` item
     that cannot be verified in the repository).
   Action: **do not** silently decide or edit around it. Stop and present only
   the `owner_blocker` items to the owner in one message, most important
   first, with a recommendation, consequences, and explicit options (including
   revising or cancelling the conflicting requirement when the premise is
   impossible).

**Hard anti-drift rules (prompt-level discipline, not runtime enforcement):**
- If resolving a finding would narrow scope, soften an acceptance criterion,
  or omit an edge case, classify it as `owner_blocker`. Uncertainty after
  checking the repo defaults to `owner_blocker`, not guessing.
- Unverified `Minor`-only edits (which bypass a delta round) are strictly
  restricted to **clarity, wording, typo, or formatting fixes that do not
  change normative behavior, acceptance criteria, contracts, or edge cases**.
  Any `Minor` item whose fix alters normative behavior must be promoted to
  `self_resolvable` `Blocking`-equivalent (requiring a delta re-check and an
  `## Auto-Resolved / Architect Calls` entry) or `owner_blocker` if it narrows
  or changes requirements.

### 2. Bounded Same-Session Delta Re-Check Loop

Every `Blocking` finding closed or dismissed as `self_resolvable` or
`already_answered` (with or without a spec edit) must be re-evaluated by
`spec-reviewer` before proceeding, as long as `owner_blocker` count is 0.

- **Round `R1` (initial review):** Invoke `spec-reviewer` fresh as today
  (spec path, optional `stage-framing.md` path, repo context; never
  brainstorming history or author conclusions).
- **Follow-up rounds `R2` and `R3` (delta re-check, max 2 follow-ups):**
  - Continue the **same** `spec-reviewer` subagent session by sending a short
    follow-up message (do not spawn a new subagent).
  - Pass **only factual items** for every `Blocking` finding from the prior
    round (plus any promoted normative `Minor` item):
    - round-qualified ID (e.g., `R1/B1`);
    - the reviewer's **original finding text/summary** (quoted or condensed
      faithfully without softening it);
    - assigned triage classification (`already_answered` or
      `self_resolvable`);
    - factual basis: exact spec section / `file:line` for `already_answered`,
      or changed spec sections (concise factual diff summary) plus verified
      `file:line` for `self_resolvable`.
  - Never pass brainstorming history, chat summaries, or persuasive arguments
    urging approval.
  - **Honest independence label:** Continuing the same session remains
    **independent of brainstorming history**, not fresh-context independent of
    the reviewer's own prior findings or the caller-authored delta. This is an
    intentional token-efficiency trade-off; both rubber-stamping and anchoring
    on the first finding are acknowledged risks mitigated by instructing the
    reviewer to re-evaluate the closure decision itself and by keeping the
    `## Auto-Resolved / Architect Calls` audit trail visible.
- **Handling new `Blocking` findings on `R2`/`R3`:** Any new `Blocking`
  finding raised in a delta round goes through the exact same 3-way triage
  with its round-qualified ID (`R2/B1`, etc.). If zero `owner_blocker` items
  remain and the current round is `< R3`, run the next follow-up delta round
  within the cap.
- **Stop / oscillation cap:** At most **2** follow-up delta rounds (`R1`
  initial + `R2` + `R3` = 3 reviewer turns maximum). If **any** `Blocking`
  finding (carried over or new) remains unresolved after `R3`, or if findings
  oscillate (a fix reopens a previously closed finding), stop immediately and
  escalate remaining items to the owner with the round-by-round history.
- **Deterministic host fallback:** If the host exposes no subagent
  session-continuation capability, or attempting to continue the existing
  `spec-reviewer` session returns an error, fall back to a fresh
  `spec-reviewer` invocation explicitly scoped to the prior round-qualified
  finding IDs, their original text, classifications, and changed spec
  sections. Do not attempt to guess whether a live session is "compacted
  beyond recall" or still "warm". Disclose the fallback in the completion
  note.
- **Non-normative `Minor`-only edits:** When `Blocking` and `Questions` are
  both empty and `Minor` fixes are strictly non-normative (clarity/wording/
  typo/formatting), no follow-up round is required; record them as architect
  calls and proceed.

### 3. Explicit Shift of Owner Review Window After Clean Review

Once `spec-reviewer` returns `nothing important left` (or only non-normative
`Minor` items closed as architect calls) and `owner_blocker` count is 0:

- Do **not** pause for an extra owner approval turn after `spec-reviewer`.
- In `rules/workflow.md` Section 2, **explicitly override** the external
  `superpowers:brainstorming` written-spec approval gate (`**User Review
  Gate:**` and the written-spec approval sentence inside `<HARD-GATE>` in
  `brainstorming/SKILL.md`) when `owner_blocker` count is 0 and the review
  loop completes clean — mirroring how `rules/workflow.md` Section 5 overrides
  `Execution Handoff` in `superpowers:writing-plans`.
- **Deliberate shift of approval window (depends on `execution.auto_start`):**
  - When `execution.auto_start: false` (default), the first post-brainstorm
    owner review window moves to `plan_ready` (or earlier only if an
    `owner_blocker` or cap escalation triggers).
  - When `execution.auto_start: true`, there is **no** human pause at
    `plan_ready` either — execution starts automatically after compaction (or
    immediately on 1–2 task skipped plans). After a clean `spec-reviewer` run,
    the owner is interrupted only by an `owner_blocker`, task `Blockers`, or
    verification failure, or reviews decisions post-hoc.
  - The `## Auto-Resolved / Architect Calls` section in the spec is
    **transparency for auditing, not an owner approval**.
- Proceed directly to `pipeline-auditor` and `writing-plans`. Leave
  `rules/workflow.md` Section 5 (`plan_ready` report format) **untouched**:
  `## Auto-Resolved / Architect Calls` stays inside the spec so it never
  conflicts with Section 5's strict report (`saved plan path`, `task count`,
  `recommended route`). Mention the spec path on `owner_blocker` escalations,
  where Section 5 does not apply.

Note on mixed outcome: if a batch contains both `self_resolvable`/
`already_answered` items and `owner_blocker` items, do not run follow-up delta
rounds yet. Apply nothing speculative for the blocked area, clearly separate
verified non-conflicting facts from the open `owner_blocker` items, and wait
for the owner's reply in one message.

### 4. `agents/spec-reviewer.md` Update

Keep the frontmatter, read-only permissions, review criteria, and exact output
headings (`## Blocking`, `## Minor`, `## Questions`, or `nothing important left`)
unchanged. Add a compact `## Delta Re-check Mode` section specifying:

- When the caller continues your existing session with round-qualified
  finding IDs (`R1/B1`, etc.), original finding text, triage classifications,
  and factual closure evidence / changed spec sections:
  - **re-evaluate each closure decision itself** (do not rubber-stamp an edit
    merely because text changed, and do not blindly defend your prior finding
    if the evidence truly closes it);
  - explicitly verify `already_answered` dismissals directly against the spec
    text and repository `file:line` cited;
  - check touched sections for new contradictions with contracts already read
    in this session;
  - do not re-read the whole repository or re-audit untouched sections from
    scratch.
- Explicitly check whether any `self_resolvable` / `architect call` fix
  silently weakened an acceptance criterion, dropped an edge case, narrowed
  scope, or hid a genuine owner-only fork / `one-way door`.
- If the caller includes brainstorming history or persuasive arguments, ignore
  them and note the independence violation in `## Blocking`.
- Return the exact same three headings (`## Blocking`, `## Minor`,
  `## Questions`), or exactly `nothing important left`.

### 5. `skills/spec-review-triage/SKILL.md`

Create a self-contained skill matching `skills/stage-framing-capture/SKILL.md`
conventions (flat YAML frontmatter `name` + `description`, no `{{SOWA_CLI}}`
placeholder needed, no extra `references/` files):

- Trigger description: invoke when `spec-reviewer` returns `Blocking` or
  `Questions` findings after spec review.
- Hard rules:
  - keep pre-spec brainstorming owner-driven;
  - assign round-qualified IDs (`R<round>/<id>`) before triaging;
  - verify completeness against the repo (`file:line`, `stage-framing.md`,
    agreed goal) before deciding;
  - never weaken requirements or drop edge cases;
  - never make normative behavior changes in unverified `Minor`-only edits;
  - run a delta re-check for **every** `Blocking` closed or dismissed as
    `self_resolvable` or `already_answered` (with or without edits);
  - record every autonomous decision in `## Auto-Resolved / Architect Calls`
    (never labeled `owner-confirmed`);
  - send factual delta only (no brainstorming history, no persuasive framing);
  - cap follow-up delta rounds at 2 (`R2`, `R3`);
  - escalate uncertainty, oscillation, or cap exhaustion as `owner_blocker`.
- Compact completeness check (codifying the owner's manual pushback).
- Decision table with concrete examples of `already_answered`,
  `self_resolvable`, and `owner_blocker`.
- Spec audit-trail format (`## Auto-Resolved / Architect Calls`).
- Same-session delta re-check prompt template (including `R<round>/<id>`,
  original finding text, triage class, and factual basis) plus the
  deterministic host fallback rule.
- Owner escalation template (most important first, recommendation,
  consequence, including revise/cancel option for impossible premises).
- Done gate checklist (including the note to proceed directly to
  `pipeline-auditor` / `writing-plans` once clean and zero `owner_blocker`
  items remain).

### 6. `rules/workflow.md` Update

Update `## 2. Fresh-Eyes Spec Review (before planning)` concisely so the
always-injected bootstrap stays lean while making every contract unambiguous:

- Assign round-qualified IDs (`R<round>/<id>`) and replace
  `blocking -> present to the owner in one message` with the 3-way triage
  (`already_answered`, `self_resolvable`, `owner_blocker`), referencing
  `spec-review-triage`.
- State the anti-drift rules (weakening requirements/ACs or dropping edge
  cases is always `owner_blocker`; `Minor`-only edits without re-check are
  strictly non-normative) and the `## Auto-Resolved / Architect Calls` trail.
- State the mandatory delta re-check rule for **every** `Blocking` item closed
  or dismissed as `self_resolvable` or `already_answered` (with or without
  spec edits): continue the existing `spec-reviewer` session (independent of
  brainstorming history, carrying original finding text + triage class +
  factual basis; max 2 follow-up rounds `R2`/`R3`; new `Blocking` items follow
  the same triage within the cap; deterministic fallback to scoped fresh call
  on continuation error or missing capability).
- Explicitly override the external `superpowers:brainstorming`
  `User Review Gate` / written-spec `<HARD-GATE>` approval pause when the
  review loop finishes clean with zero `owner_blocker` items: proceed directly
  to `pipeline-auditor` / `writing-plans` (note that `plan_ready` is the next
  owner pause only when `execution.auto_start: false`; with
  `execution.auto_start: true` there is no pause until a blocker or post-hoc
  review). Do not modify `rules/workflow.md` Section 5.

### 7. Contract Guards, Tests, and README

- `scripts/check-contracts.mjs`:
  - Add `SPEC_REVIEW_TRIAGE_REQUIRED_TOKENS` and register `spec-review-triage`
    in `SKILL_CONTRACTS` (updating `EXPECTED_SKILLS` to 3 sorted skills:
    `sowa-config`, `spec-review-triage`, `stage-framing-capture`).
  - Add concise workflow/agent contract token assertions:
    - `WORKFLOW_SPEC_REVIEW_TOKENS` (e.g., `spec-review-triage`,
      `already_answered`, `self_resolvable`, `owner_blocker`,
      `Auto-Resolved / Architect Calls`, `R<round>/<id>`, `User Review Gate`,
      `superpowers:brainstorming`);
    - `AGENT_SPEC_REVIEW_TOKENS` for `spec-reviewer` (`Delta Re-check Mode`,
      `re-evaluate`, `already_answered`, `nothing important left`).
- Tests:
  - `tests/skills/contracts.test.mjs`: update CLI assertion from `2 skills` to
    `3 skills`; add missing-file, missing-token, and forbidden-pattern tests
    for `spec-review-triage`; add workflow/spec-reviewer token checks and
    README token checks.
  - `tests/skills/plugin-skill.test.mjs`: update default `loadSkills()` and
    `setup()` expectations to 3 skills in sorted order
    `['sowa-config', 'spec-review-triage', 'stage-framing-capture']`, and
    verify `spec-review-triage` metadata and path.
  - `tests/commands/init-command.test.mjs`: update `h.skills.length` from `2`
    to `3` and sorted skill ID list to include `'spec-review-triage'`.
- `README.md`:
  - Add `### spec-review-triage` describing the 3-way triage,
    `Auto-Resolved / Architect Calls` trail (inside the spec; Section 5
    unchanged), mandatory delta re-check for
    `self_resolvable`/`already_answered` `Blocking` findings (with honest
    `independent of brainstorming history`, prompt-level contract, and max 2
    follow-ups `R2`/`R3` notes), `execution.auto_start: false` vs `true`
    review-window behavior, and `Not verified` boundaries (live OpenCode V2
    session continuation, skill loading, and real-world triage quality). Keep
    one-off next-slice calibration checks out of `README.md`.

## Error Handling and Edge Cases

- **Subagent session continuation unavailable or returns an error:** fall back
  immediately to a fresh `spec-reviewer` invocation explicitly scoped to the
  prior `R<round>/<id>` findings, original text, triage classes, and changed
  sections; disclose the fallback in the report. Never guess session warmth.
- **Reviewer detects brainstorming history or persuasive arguments in
  follow-up:** report in `## Blocking`; main agent must drop persuasion and
  follow factual-delta discipline (or escalate if unresolved).
- **New `Blocking` finding on `R2`/`R3`:** triage with its own `R<round>/<id>`;
  another delta round runs only if still within the `R3` cap and zero
  `owner_blocker` items exist.
- **Finding oscillates or remains open after `R3`:** stop looping immediately
  and escalate remaining items to the owner with the round-by-round history.
- **Mixed batch (`self_resolvable`/`already_answered` + `owner_blocker`):**
  pause for the owner immediately without running speculative delta rounds on
  blocked areas.
- **Normative change disguised as `Minor`:** forbidden to skip re-check;
  promote to `self_resolvable` `Blocking`-equivalent (delta re-check +
  audit trail) or `owner_blocker`.
- **Owner-delegated vs owner-confirmed clarity:** autonomous fixes in
  `## Auto-Resolved / Architect Calls` are labeled as architect calls /
  `self_resolvable`, never as `owner-confirmed`.
- **Clean pass `R1`:** zero extra token cost — `spec-review-triage` is not
  loaded and no follow-up delta call is made.
- **Non-git or config-less repos:** works identically with zero dependency on
  git, worktrees, or `.sowa/config.json`.

## Verification Plan (High-Level)

- Permanent repo checks (from `AGENTS.md`):
  - `npm run check` — must report `ok (7 agents, 3 skills, workflow.md)`.
  - `npm test` — full Node unit test suite must pass with zero regressions.
  - Note: contract token tests verify wording presence only, not LLM triage
    judgment or real-world stop reduction.
- Manual / `Not verified` in automated tests:
  - Live OpenCode V2 skill discovery/loading of `spec-review-triage`.
  - Live OpenCode V2 continuation of the same `spec-reviewer` subagent
    session (deterministic fallback covers hosts that cannot continue).
  - Real-world behavioral quality of triage classification.
- Lightweight next-slice calibration check (no new tooling or registry):
  - On the next real slice using `spec-review-triage`, informally note in the
    slice completion message or owner notes:
    1. how many `owner_blocker` escalations occurred after `spec-reviewer`;
    2. how many `self_resolvable` / `already_answered` decisions the owner had
       to revert after reading `## Auto-Resolved / Architect Calls` or the
       plan.

## Open Questions

None.
