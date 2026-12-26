---
name: spec-review-triage
description: Use when `spec-reviewer` returns `Blocking` or `Questions` findings on a design spec after brainstorming. Guides round-qualified 3-way triage (`already_answered`, `self_resolvable`, `owner_blocker`), anti-drift checks, `## Auto-Resolved / Architect Calls` recording, bounded same-session delta re-checks (`R2`/`R3`), and focused owner escalations.
---

# Spec Review Triage

Use this skill after `spec-reviewer` returns `Blocking` or `Questions`
findings. Pre-spec brainstorming stays owner-driven; this procedure applies
strictly after `spec-reviewer` runs.

## Hard Rules

- **Assign round-qualified IDs first.** Label every finding `R<round>/<id>`
  (for example `R1/B1`, `R1/M2`, `R2/B1`) where `R1` is the initial pass and
  `R2`/`R3` are the at most two follow-up delta rounds.
- **Verify before deciding.** Check every premise against the repository
  (`file:line`), `stage-framing.md`, and the agreed brainstorming goal before
  choosing a resolution.
- **Keep prompt-level anti-drift rules strict.** (These are prompt-level
  contracts, not runtime enforcement.) Never narrow scope, soften an acceptance
  criterion, or drop an edge case to close a finding — that is always an
  `owner_blocker`. Uncertainty after checking the repo defaults to
  `owner_blocker`, not guessing.
- **Guard `Minor`-only edits.** Unverified `Minor` fixes that skip a delta
  round are restricted to clarity, wording, typo, or formatting changes that do
  not alter normative behavior, contracts, ACs, or edge cases. Promote any
  normative `Minor` fix to `self_resolvable` `Blocking`-equivalent (delta
  re-check + audit trail) or `owner_blocker`.
- **Re-check every closed or dismissed `Blocking`.** Any `Blocking` finding
  (or promoted normative `Minor`) closed as `self_resolvable` **or**
  `already_answered` — with or without a spec edit — requires a follow-up delta
  round (an intentional safety-over-tokens trade-off against self-rationalized
  dismissals).
- **Record autonomous outcomes honestly.** Log every `self_resolvable`
  resolution and every `already_answered` dismissal of a `Blocking` finding in
  `## Auto-Resolved / Architect Calls` inside the spec (class + cited
  evidence). Never label an autonomous call as `owner-confirmed`.
- **Keep delta messages factual.** Never send brainstorming history, chat
  summaries, or persuasive arguments urging approval.
- **Enforce the cap.** Maximum 2 follow-up delta rounds (`R2`, `R3` — 3 reviewer
  turns total). Escalate any unresolved `Blocking` after `R3` or any
  oscillation.

## Completeness Check (before triaging)

Before asking the owner or editing the spec, verify:

1. Are all material codebase claims checked directly at `file:line`?
2. Does the recommended technical fix satisfy the original brainstorming goal
   and `stage-framing.md` seams/`Non-Goals` without dropping any condition?
3. Did you evaluate alternatives and trade-offs instead of picking the first
   surface option?
4. If you think the owner must decide, is it genuinely outside the repo and
   agreed goal (not merely an extra lookup you have not run yet)?

## 3-Way Triage Table

| Class | Criteria | Action | Examples |
| :--- | :--- | :--- | :--- |
| `already_answered` | Already resolved verbatim in the spec, `stage-framing.md`, or verified repo contract (`file:line`). | No edit for this item; cite exact location. Record `Blocking` dismissals in `## Auto-Resolved / Architect Calls` (class + evidence). **If `Blocking`, still run delta re-check.** | Reviewer missed a rule already written in spec §3 or enforced in `scripts/check-contracts.mjs`. |
| `self_resolvable` | Technical gap, missed edge case, contract mismatch, or ambiguity solvable without changing the agreed goal, requirements, ACs, or framing boundaries. | Verify `file:line`, edit spec in place if needed, add `## Auto-Resolved / Architect Calls` entry. **If `Blocking`, run delta re-check.** | Missing error-code reuse matching existing module convention; unspecified fallback order when existing code defines one. |
| `owner_blocker` | Objective task contradiction/impossibility; weakening/deferring/dropping accepted requirements, ACs, or edge cases; conflict with `stage-framing.md` or `Non-Goals`; unstated product/business/UX/cost/security choice; irreversible `one-way door`; unverified external/prod claim (`## Questions`). | Stop immediately. Escalate only `owner_blocker` items to the owner; run no delta rounds and make no speculative edits in blocked areas. Report verified non-conflicting facts separately and wait for the owner's reply. | Task asks for X but existing external API makes X impossible without cancelling a requirement; breaking wire format; unknown production SLA. |

## Audit-Trail Format (inside the spec)

```markdown
## Auto-Resolved / Architect Calls

- **`R1/B1` (`already_answered`, verified in `R2`):** *Evidence:* `<spec section>` / `<file:line>` — no normative change.
- **`R1/B2` (`self_resolvable`, verified in `R2`):** *Chosen:* <option>. *Rejected:* <alternative>. *Why:* <1-2 sentences>. *Evidence:* `<file:line>` / `<framing section>`.
```

Do not copy this list into `rules/workflow.md` Section 5's strict
`plan_ready` report; the trail lives inside the spec as transparency (not
owner approval).

## Same-Session Delta Re-Check Template (`R2` / `R3`)

Continue the **same** `spec-reviewer` subagent session (independent of brainstorming history,
though not of its own prior findings or the caller-authored delta). Send only
factual entries:

```text
Delta re-check (<R2 or R3>) for <spec-path>.
Optional framing path: <stage-framing.md or none>.
Closed/dismissed items since the prior round:
- <R1/B1> | class: <already_answered | self_resolvable> | original: "<faithful original finding text>" | basis: <exact spec section & file:line, or changed spec sections + minimal factual diff summary>
Re-evaluate each closure decision itself, check touched sections for regressions against contracts already read, and verify no AC/edge case was silently weakened. Return ## Blocking, ## Minor, ## Questions, or exactly: nothing important left.
```

**Deterministic host fallback:** If the host exposes no subagent
session-continuation capability, or continuing the session returns an error,
invoke a fresh `spec-reviewer` scoped strictly to the prior `R<round>/<id>`
findings, original text, triage classes, and changed spec sections. Do not
guess whether a session was compacted; disclose the fallback in the
completion note.

**New findings on `R2`/`R3`:** Assign new round-qualified IDs (`R2/B1`, etc.)
and run the same 3-way triage. Only run another delta round if zero
`owner_blocker` items remain and the round is still within `R3`.

## Owner Escalation Format (only when `owner_blocker` > 0, cap hit, or oscillation)

Lead with the most important blocker first and reference the spec path:

```markdown
Spec review blocked on `<spec-path>` (<round>; <reason: owner_blocker | R3 cap | oscillation>).

1. **`R1/B1` — <short title>**
   - Why human input is required: <impossibility / requirement change / one-way door / unverified external fact>
   - Options: (A) <option + consequence> / (B) <option + consequence> (include revise/cancel requirement if premise is impossible)
   - Recommendation: <option and 1-sentence reason>
```

Keep verified non-conflicting facts separated from open `owner_blocker` items.
On mixed batches, pause for the owner immediately: run no delta rounds and make
no speculative edits in blocked areas, report verified non-conflicting facts
separately, and wait for the owner's reply.

## Done Gate

- [ ] Every finding assigned `R<round>/<id>` and classified as `already_answered`, `self_resolvable`, or `owner_blocker`.
- [ ] Zero silent scope cuts, softened ACs, or normative `Minor`-only edits without delta re-check.
- [ ] Every `self_resolvable` resolution and every `already_answered` `Blocking` dismissal recorded in `## Auto-Resolved / Architect Calls` (never labeled `owner-confirmed`).
- [ ] Every closed/dismissed `Blocking` re-evaluated in `R2`/`R3` (same-session continuation or disclosed scoped fallback), with no brainstorming history or persuasion sent.
- [ ] If clean and zero `owner_blocker` remain, proceed directly to `pipeline-auditor` and `writing-plans` (without modifying Section 5's `plan_ready` report).
