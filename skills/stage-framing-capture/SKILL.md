---
name: stage-framing-capture
description: Use when saving, locking, updating, or handing off a stage framing document (`docs/superpowers/stages/<stage-id>-framing.md`) after milestone brainstorming, owner answers to `NEEDS_DECISIONS`, delegated decisions, or a mid-stage framing fix. Distills conversation-only architectural conclusions into a self-sufficient stage contract so compaction or fresh S1 agents do not reopen or lose the brainstorm.
---

# Stage Framing Capture

`stage-framer` sees only the repository; the main agent holds the live brainstorm (owner intent, rejected options, delegated calls, agreed boundaries, and open questions). This skill distills that context into `docs/superpowers/stages/<stage-id>-framing.md` so a fresh agent with only the repo, framing doc, and linked artifacts reaches the same architectural decisions without seeing the chat.

## Hard Rules

- **Audit before writing.** Never copy `stage-framer`'s proposed framing verbatim, and never paste chat transcripts or duplicate large specs — distill operative rules and link to details.
- **Keep status and attribution honest.** Keep status `Draft` while any blocking owner fork is open. `Locked` requires explicit owner confirmation or explicit owner delegation for every blocking fork (silence, vague "ok", or subagent advice is not approval). Label every decision as `owner-confirmed` or `owner-delegated` with chosen option, rejected options, rationale, and consequences.
- **Ground every claim in the repo.** Verify baseline `HEAD` SHA, paths, contracts, schemas, and tests against the current repository before writing. Mark unverified external/runtime facts `Not verified`, mark uncommitted/untracked drafts with their actual status, and leave unrelated dirty files untouched.
- **Preserve negative boundaries.** Explicitly capture non-goals, architectural invariants, rejected workarounds, and stop/escalation rules so fresh agents do not revive discarded approaches.
- **Fresh review ≠ capture audit.** A fresh-context reviewer tests whether the document is self-sufficient against the repo, not whether chat nuances were captured. Never skip the capture audit because a reviewer passed.

## Modes

- **Initial Capture / Lock:** Run the full workflow after milestone brainstorming or owner answers to `NEEDS_DECISIONS`.
- **Mid-Stage Sync:** On mid-stage seam conflicts or broken assumptions, obtain explicit owner approval first, apply a minimal diff directly (do not re-invoke `stage-framer`), add a dated Revision Log entry, and run steps 4–6.

## Workflow

1. **Assemble sources.** Collect the `stage-framer` report (`Blocking decisions`, `Balance & Risks`, `Evidence`), relevant conversation turns (owner choices, corrections, delegations), linked specs/ADRs, and verified repo state (`HEAD` SHA and working-tree caveats).
2. **Run a compact capture audit (internal).** Account for every item below as `Captured`, `Linked`, `Deferred` (with target slice/owner), or `Dropped` (ephemeral) before editing — do not dump a verbose audit table into chat:
   - stage goal, observable outcome, and stage-vs-slice rationale;
   - verified baseline facts and corrections to stale chat/plan claims;
   - decisions (chosen, rejected, why, consequences, `owner-confirmed` vs `owner-delegated`) and open owner-only forks;
   - architectural invariants, layer ownership, forbidden shortcuts, non-goals, and stop rules;
   - slice map (vertical value, order/waves, per-slice in-scope / do-not-touch / deferred notes) and cross-slice seams, contracts, versioning/migration constraints, and verification hooks;
   - risks, hidden dependencies, terminology, `Not verified` items, and every open question from drafts or owner messages (answered, deferred, or blocking).
3. **Write into canonical sections.** Edit `docs/superpowers/stages/<stage-id>-framing.md` in place (or create after `stage-framer` returns `READY`), preserving the section structure required by `agents/stage-framer.md` and `rules/workflow.md`. Place slice-local notes under that slice's deferred section. Record a dated Revision Log entry.
4. **Run the fresh-context test.** If the host exposes a read-only fresh subagent, dispatch SOWA's `stage-framing-reviewer` subagent with **only** the repo path, baseline SHA, stage id, framing path, and the questions below — never pass chat history, summaries, or conclusions. If unavailable, run a self-audit and disclose that limitation in the report. The document alone must answer:
   - Goal, scope, non-goals, slice order, and starting slice?
   - Fixed decisions, rejected alternatives (with reasons), and remaining agent discretion?
   - Hard architectural boundaries, invariants, cross-slice seams, and verification hooks?
   - Open forks, `Draft` / `Not verified` items, next owner action, and accuracy of all paths/claims at baseline SHA?
   Close every gap in the document; never argue gaps away from memory.
5. **Validate and sync.** Verify links, placeholders, EOL/encoding, and diff hygiene. Run the repository's documented contract/doc checks. If workflow rules require updating a roadmap/index, apply only the minimal consistent edit.
6. **Report concisely.** Output: framing path, status (`Locked` or `Draft`), recorded decisions (with attribution), explicitly `Deferred`/`Dropped` items, remaining blocking forks, checks run (including fresh reviewer vs self-audit), and S1 readiness.

## Example

Weak:
> Owner decided to derive compose files automatically and isolate slice ports.

Captured:
> **D1 = Derived compose overlay (owner-confirmed):** generate a per-slice compose overlay from the project's base compose file at slice start. Rejected: hand-maintained per-slice compose copies (drift from base) and mutating the repo's tracked `docker-compose.yml` in place (breaks git hygiene). Consequence: base compose stays read-only; overlay generator owns port and project-name overrides. **D2 = Port probing fallback (owner-delegated):** retry ephemeral port allocation up to 3 attempts before failing fast; accepted trade-off is bounded startup latency under contention.

## Done Gate

- [ ] Every brainstorm conclusion is `Captured`, `Linked`, `Deferred`, or explicitly `Dropped` (no chat-only decisions or unaddressed draft questions).
- [ ] Every decision records chosen, rejected, why, consequence, and `owner-confirmed` / `owner-delegated` attribution; status is `Locked` only with zero open blocking forks.
- [ ] Fresh-context check passed (independent reviewer or disclosed self-audit); all paths, links, baseline SHA, untracked drafts, and `Not verified` labels verified.
- [ ] Revision Log updated, diff limited to agreed files, and repository checks reported.