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
after spec edits, and spawning a brand-new `spec-reviewer` subagent from
scratch wastes substantial tokens re-reading the entire repository and
untouched spec sections. The existing `spec-reviewer` subagent session already
has a clean context free of brainstorming history, so continuing that same
session with a factual delta preserves independence while avoiding redundant
reads.

This is a single isolated slice (no stage framing required). Human ownership
of brainstorming before `spec-reviewer` is intentionally unchanged; automation
applies strictly after `spec-reviewer` returns findings.

## Goals

- Replace the blanket `blocking -> present to the owner` rule in
  `rules/workflow.md` Section 2 with a 3-way triage (`already_answered`,
  `self_resolvable`, `owner_blocker`) so technical, goal-derived findings are
  resolved autonomously while genuine human forks still escalate immediately.
- Prevent silent scope/requirement drift: forbid weakening or dropping
  accepted requirements, acceptance criteria, or edge cases to close a
  finding, and record every autonomous resolution in a compact audit trail
  inside the spec (`## Auto-Resolved / Architect Calls`).
- Add a bounded same-session delta re-check loop after any `self_resolvable`
  edit to a `Blocking` finding: continue the existing `spec-reviewer` subagent
  session with a factual delta only (no brainstorming history, no persuasive
  rationale), capped at 2 follow-up delta rounds. Fall back to a scoped fresh
  `spec-reviewer` invocation only when the host cannot continue the existing
  session.
- Update `agents/spec-reviewer.md` with a compact `Delta Re-check Mode` while
  preserving its exact three required report headings (`## Blocking`,
  `## Minor`, `## Questions`).
- Proceed directly to `pipeline-auditor` and `writing-plans` without an extra
  owner pause once `spec-reviewer` returns `nothing important left` and zero
  `owner_blocker` items remain (while preserving the owner-facing report of
  what was resolved).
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
- No automated live OpenCode V2 host verification of subagent session
  continuation or skill loading; those remain manual (`Not verified`).

## Verified Baseline and Repository Facts

At `HEAD` `df4b70651f0d1ccc7ddffb530895b4d46e2729f6`:

- `rules/workflow.md` Section 2 (`## 2. Fresh-Eyes Spec Review (before planning)`)
  currently directs the main agent to escalate all `blocking` findings to the
  owner without distinguishing technical/goal-derived fixes from genuine
  owner forks, and defines no re-check loop after edits.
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
    same-session `spec-reviewer` verification and an explicit audit trail,
    removing repetitive owner pushback turns and full-repo re-review token cost.
  - Cost of skipping: owners keep manually triaging technical findings or
    paying for full fresh `spec-reviewer` passes after every small spec edit.

## Design

### 1. Three-Way Triage Contract (`rules/workflow.md` + `skills/spec-review-triage/SKILL.md`)

When `spec-reviewer` returns any findings (`Blocking`, `Minor`, or
`Questions`), the main agent loads `spec-review-triage` (whenever any
`Blocking` or `Questions` item is present; trivial `Minor`-only edits may be
applied directly as architect calls without loading the full skill) and
classifies every item into exactly one category:

1. **`already_answered`** — already resolved in the current spec text,
   `stage-framing.md`, or verified repository contracts (`file:line`).
   Action: do not edit for this item; note the short reference when reporting
   or sending delta follow-up.
2. **`self_resolvable`** — a technical/engineering gap, missed edge case,
   contract mismatch, ambiguity, or minor fix that can be resolved cleanly
   without changing the agreed goal, requirements, acceptance criteria, or
   `stage-framing.md` boundaries. Includes technical items placed under
   `## Blocking` by `spec-reviewer`.
   Action: verify relevant repository facts (`file:line`), update the spec in
   place, and append a concise entry to `## Auto-Resolved / Architect Calls` in
   the spec (finding ID, chosen option, rejected option, rationale, and
   `file:line` / framing premise).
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

**Hard anti-drift rule:** If resolving a finding would narrow scope, soften an
acceptance criterion, or omit an edge case, classify it as `owner_blocker`.
Uncertainty after checking the repo defaults to `owner_blocker`, not guessing.

### 2. Bounded Same-Session Delta Re-Check Loop

Because `self_resolvable` edits to `## Blocking` items change design details,
they must be re-verified independently before proceeding — without paying the
token cost of a brand-new full-repo review.

- **Pass 1 (initial review):** Invoke `spec-reviewer` fresh as today (spec
  path, optional `stage-framing.md` path, repo context; never brainstorming
  history or author conclusions).
- **Follow-up passes (delta re-check, max 2):** Whenever any `Blocking` item
  was edited as `self_resolvable` and `owner_blocker` count is 0:
  - Continue the **same** `spec-reviewer` subagent session by sending a short
    follow-up message (do not spawn a new subagent).
  - Pass **only factual pointers**: resolved/dismissed finding IDs, exact
    sections changed (or a concise factual diff summary), and newly verified
    `file:line` references. Never pass brainstorming history, chat summaries,
    or persuasive arguments urging approval.
  - Because the existing session already has no brainstorming history, it keeps
    fresh-context independence while reusing its already-read repo context.
- **Host fallback:** If the host cannot continue the existing subagent session
  (API unavailable, session lost, or compacted beyond recall), fall back to a
  fresh `spec-reviewer` call explicitly scoped to the previous finding IDs and
  changed spec sections, and disclose that fallback in the completion note.
- **Stop / oscillation cap:** Allow at most **2** follow-up delta re-checks
  (at most 3 reviewer turns total: pass 1 + 2 follow-ups). If any `Blocking`
  item remains open after round 2, or findings oscillate (a fix reopens a
  previously closed issue), stop and escalate the remaining items to the owner.
- **Minor-only edits:** Minor-only fixes (`Blocking` empty, `Questions` empty)
  do not require a follow-up round; record them as architect calls and proceed.

### 3. Autonomous Continuation After Clean Review

Once `spec-reviewer` returns `nothing important left` (or only `Minor` items
closed as architect calls) and `owner_blocker` count is 0:

- Do **not** pause for an extra owner approval turn after `spec-reviewer`.
- Override the `User Review Gate` handoff after a clean spec review so the
  workflow proceeds directly to `pipeline-auditor` and `writing-plans` (where
  the existing `plan_ready` stop gate and `sowa_compact` still apply).
- Include the concise summary of `Auto-Resolved / Architect Calls` in the spec
  itself and mention the count/path briefly when reporting at the next gate
  (`plan_ready` or any `owner_blocker` escalation), so the owner can audit
  every autonomous choice in seconds without being interrupted mid-flow.

Note on mixed outcome: if a batch contains both `self_resolvable` fixes and
`owner_blocker` items, do not run follow-up delta re-check rounds yet. Apply
nothing speculative for the blocked area, clearly separate already-verified
non-conflicting facts from the open `owner_blocker` items, and wait for the
owner's reply in one message.

### 4. `agents/spec-reviewer.md` Update

Keep the frontmatter, read-only permissions, review criteria, and exact output
headings (`## Blocking`, `## Minor`, `## Questions`, or `nothing important left`)
unchanged. Add a compact `## Delta Re-check Mode` section specifying:

- When the caller continues your existing session with resolved finding IDs
  and changed spec sections, verify only those addressed items, the touched
  sections, and regressions against contracts already read in this session.
- Do not re-read the whole repository or re-audit untouched sections from
  scratch.
- Explicitly check whether any `self_resolvable` / `architect call` fix
  silently weakened an acceptance criterion, dropped an edge case, narrowed
  scope, or hid a genuine owner-only fork / `one-way door`.
- If the caller includes brainstorming history or persuasive arguments, ignore
  them and note the fresh-context violation in `## Blocking`.
- Return the exact same three headings (`## Blocking`, `## Minor`,
  `## Questions`), or exactly `nothing important left`.

### 5. `skills/spec-review-triage/SKILL.md`

Create a self-contained skill matching `skills/stage-framing-capture/SKILL.md`
conventions (flat YAML frontmatter `name` + `description`, no `{{SOWA_CLI}}`
placeholder needed, no extra `references/` files):

- Trigger description: invoke when `spec-reviewer` returns `Blocking` or
  `Questions` findings after spec review.
- Hard rules: keep brainstorm owner-driven; verify completeness against repo
  before deciding; never weaken requirements or drop edge cases; record every
  autonomous decision; never send brainstorming history or persuasive framing
  in delta re-checks; cap follow-up delta rounds at 2; escalate uncertainty.
- Compact completeness check (codifying the owner's manual pushback: repo
  grounding at `file:line`, alignment with stated goal and `stage-framing.md`,
  trade-offs checked, genuine human-only blocker test).
- Decision table with concrete examples of `already_answered`,
  `self_resolvable`, and `owner_blocker`.
- Spec audit-trail format (`## Auto-Resolved / Architect Calls`).
- Same-session delta re-check prompt template (factual delta only) and host
  fallback rule.
- Owner escalation template (most important first, recommendation,
  consequence, including revise/cancel option for impossible premises).
- Done gate checklist (no silent scope cuts, audit trail written, delta
  re-check clean or max-2 cap escalated, proceed straight to `pipeline-auditor`
  when clean).

### 6. `rules/workflow.md` Update

Update `## 2. Fresh-Eyes Spec Review (before planning)` concisely so the
always-injected bootstrap stays lean while making the rules unambiguous:

- Replace `blocking -> present to the owner in one message` with the 3-way
  triage (`already_answered`, `self_resolvable`, `owner_blocker`), referencing
  `spec-review-triage` for the checklist and templates.
- State the anti-drift rule (weakening requirements or dropping edge cases is
  always `owner_blocker`) and spec audit-trail section
  (`## Auto-Resolved / Architect Calls`).
- State the same-session delta re-check rule (continue the existing
  `spec-reviewer` session with factual delta only; max 2 follow-up rounds;
  scoped fresh fallback only if session continuation is unavailable).
- State the direct continuation rule: when `spec-reviewer` returns
  `nothing important left` (or only minor architect calls) and zero
  `owner_blocker` items remain, proceed directly to `pipeline-auditor` /
  `writing-plans` without an extra owner pause (overriding the post-spec
  review pause when no `owner_blocker` remains).

### 7. Contract Guards, Tests, and README

- `scripts/check-contracts.mjs`:
  - Add `SPEC_REVIEW_TRIAGE_REQUIRED_TOKENS` and register `spec-review-triage`
    in `SKILL_CONTRACTS` (which updates `EXPECTED_SKILLS` to 3 sorted skills:
    `sowa-config`, `spec-review-triage`, `stage-framing-capture`).
  - Add concise workflow/agent contract token assertions:
    - `WORKFLOW_SPEC_REVIEW_TOKENS` (e.g., `spec-review-triage`,
      `self_resolvable`, `owner_blocker`, `Auto-Resolved / Architect Calls`,
      `same-session` / follow-up delta re-check wording);
    - `AGENT_SPEC_REVIEW_TOKENS` for `spec-reviewer` (`Delta Re-check Mode`,
      `nothing important left`).
- Tests:
  - `tests/skills/contracts.test.mjs`: update CLI assertion from `2 skills` to
    `3 skills`; add missing-file, missing-token, and forbidden-pattern tests
    for `spec-review-triage`; add workflow/spec-reviewer token checks if
    covered there (or in the existing contract tests); add README token checks.
  - `tests/skills/plugin-skill.test.mjs`: update default `loadSkills()` and
    `setup()` expectations to 3 skills in sorted order
    `['sowa-config', 'spec-review-triage', 'stage-framing-capture']`, and
    verify `spec-review-triage` metadata and path.
  - `tests/commands/init-command.test.mjs`: update `h.skills.length` from `2`
    to `3` and sorted skill ID list to include `'spec-review-triage'`.
- `README.md`:
  - Add `### spec-review-triage` describing the 3-way triage,
    `Auto-Resolved / Architect Calls` trail, same-session delta re-check (max 2
    follow-ups), direct continuation to `pipeline-auditor` / `writing-plans`
    when clean, and an explicit `Not verified` note that live OpenCode V2
    subagent session continuation and skill loading are verified manually.

## Error Handling and Edge Cases

- **Subagent session continuation unavailable in host:** fall back to a fresh
  `spec-reviewer` invocation explicitly scoped to prior finding IDs and
  changed sections; disclose the fallback in the report rather than claiming
  same-session reuse.
- **Reviewer detects fresh-context violation in follow-up:** report in
  `## Blocking`; main agent must stop trying to persuade the reviewer and
  follow factual-delta discipline (or escalate if unresolved).
- **Finding oscillates or exceeds 2 follow-up delta rounds:** stop autonomous
  looping immediately and escalate remaining items to the owner with the full
  history of attempted fixes.
- **Mixed batch (`self_resolvable` + `owner_blocker`):** pause for the owner
  immediately without running speculative delta rounds on blocked areas.
- **Owner-delegated vs owner-confirmed clarity:** autonomous fixes recorded in
  `## Auto-Resolved / Architect Calls` are labeled as architect calls /
  `self_resolvable`, never as `owner-confirmed`.
- **Clean pass 1:** zero extra token cost — `spec-review-triage` is not loaded
  and no follow-up delta call is made.
- **Non-git or config-less repos:** works identically with zero dependency on
  git, worktrees, or `.sowa/config.json`.

## Verification Plan (High-Level)

- Permanent repo checks (from `AGENTS.md`):
  - `npm run check` — must report `ok (7 agents, 3 skills, workflow.md)`.
  - `npm test` — full Node unit test suite must pass with zero regressions.
- Manual / `Not verified` in automated tests:
  - Live OpenCode V2 skill discovery/loading of `spec-review-triage`.
  - Live OpenCode V2 continuation of the same `spec-reviewer` subagent
    session with warm context (fallback covers hosts that cannot continue).
  - Real-world behavioral quality of the LLM triage classification.

## Open Questions

None.
