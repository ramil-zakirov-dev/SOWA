# SOWA Config Skill Enablement Narrative Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rewrite the `sowa-config` skill from conservative disabled-by-default advice to a full-enablement narrative with gap remediation, enablement spec, safe write/commit protocol, contract guard tests, and synchronized README documentation.

**Architecture:** `skills/sowa-config/SKILL.md` and `references/assessment.md` define the full-enablement target, gap classification, ready vs enablement paths, and write protocol. `scripts/check-contracts.mjs` gains required-token and whitespace-normalized forbidden-phrase guards with fixture tests in `tests/skills/contracts.test.mjs`. `README.md` documents the new behavior.

**Tech Stack:** Markdown skill content, Node.js >=20 ESM, zero runtime dependencies, `node:test`, `node:fs`, `node:path`.

**Spec:** `docs/superpowers/specs/2026-12-21-sowa-config-enablement-narrative-design.md`

## Global Constraints

- SOWA stays pure ESM JavaScript with zero runtime dependencies; Node.js `>=20`.
- Do not edit `AGENTS.md`, `package.json`, `.sowa/config.json`, `scripts/config.mjs`, `scripts/slice/`, `agents/`, `rules/workflow.md`, or `index.js`.
- Preserve all existing required skill/reference/README tokens enforced by tests; preserve existing config schema and validator semantics.
- `skills/sowa-config/references/schema.md` and `references/assessment.md` must not contain `{{SOWA_CLI}}`; only `SKILL.md` may contain it.
- Do not quote removed conservative phrases anywhere in the skill files, even to negate them, because the contract guard rejects their presence.
- All modified files are UTF-8 without BOM, LF, final newline.
- Spec and plan documents remain untracked under `docs/`; task commits include only the files listed in each task.
- Code comments must not cite specs, plans, docs, ADRs, or checklists.
- Automated tests never invoke a live OpenCode V2 host; live host skill loading remains manual verification and expected `Not verified`.

## Review Focus

1. Existing token preservation: rewriting the skill and README must not drop any token asserted by existing tests (`{{SOWA_CLI}}`, `config validate`, `explicit confirmation`, `subagents.shell_timeout`, `1-2 task plan`, `compaction is skipped`, `background: true`, README and `/sowa-init` tokens) — Task 2 runs the full contract guard and README test against the rewritten files.
2. Forbidden conservative phrase reintroduction, including line-wrapped text: the removed phrases must be absent and the guard must normalize whitespace before matching — Task 2 adds a wrapped-line fixture test.
3. Write-protocol edge cases: dirty tracked target path is a blocker, untracked agreed target file is inspected then updated/committed, non-git skips preflight until after `git init`, validation happens before any commit, and `.env`/secret-bearing files are never staged or committed — Task 1 content must state these rules and Task 2 guard tokens pin the narrative.
4. Gap/exception policy: no capability disabled merely because a prerequisite is missing; compose remediation comes only from project facts or owner-supplied services (never invented services or dummy compose); `CONFIG_MISSING_ENV` keeps the sandbox enabled — Task 1 content must state these rules without forbidden phrases.
5. README `/sowa-init` and write-scope sync: README must no longer claim the skill only writes `.sowa/config.json` or asks a "question" step, while keeping `/sowa-init` contract tokens — Task 1 updates README and Task 2 extends the README token test.

## Verification Plan

- **Pipeline audit:** `READY (at 2f1a01376041f7a0535d1ade51a2dfbb8c3f6999; audit ran at 917f0d9, pipeline sources unchanged by the code-only commit 2f1a013)`.
- **Slice base:** `2f1a01376041f7a0535d1ade51a2dfbb8c3f6999` (current HEAD; parent of the Task 1 commit). Isolation is disabled (`worktree.enabled: false`, `sandbox.enabled: false`); work is committed directly on main by the orchestrator after each `task-verifier PASS`.
- **Task-level / Slice-level:** permanent commands from `AGENTS.md` `## Checks` — `npm run check`, `npm test`. Run both for each task and at slice verification; slice verification additionally runs `git diff --check 2f1a01376041f7a0535d1ade51a2dfbb8c3f6999..HEAD` and the full pipeline.
- **Not applicable:** permanent opt-outs from `AGENTS.md`: install (`none — zero runtime dependencies`), single test (`none — use npm test`), lint/format (`none`), typecheck (`none`), build (`none`), integration/E2E (`none`), CI (`none`).
- **Slice exceptions:** none.
- **Expected Not verified:** live OpenCode V2 host skill advertisement, loading of the rewritten `sowa-config` body/references, and `/sowa-init` invocation with the updated skill workflow. Automated tests mock the host and only verify content/contracts; report as `Not verified`, never `PASS`.

---

### Task 1: Rewrite skill content and README to the enablement-first narrative

**Files:**
- Modify: `skills/sowa-config/SKILL.md`
- Modify: `skills/sowa-config/references/assessment.md`
- Modify: `README.md`

**Interfaces:**
- Consumes: spec `docs/superpowers/specs/2026-12-21-sowa-config-enablement-narrative-design.md` sections 1-2 and constraints; existing `skills/sowa-config/references/schema.md` contract.
- Produces:
  - `SKILL.md` contains exact tokens: `{{SOWA_CLI}}`, `config validate`, `.sowa/config.json`, `references/schema.md`, `references/assessment.md`, `explicit confirmation`, `references missing environment variable`, `subagents.shell_timeout`, `full-enablement target`, `enablement spec`. It must not contain the forbidden phrases ``write only `.sowa/config.json` ``, ``do not edit `.gitignore` ``, or `whether to enable worktree isolation and sandbox`.
  - `assessment.md` contains exact tokens: `1-2 task plan`, `compaction is skipped`, `subagents.shell_timeout`, `max_timeout_ms`, `default_timeout_ms`, `background: true`, `worktree.enabled: true`, `sandbox.enabled: true`, `compaction.mode: "auto"`, `execution.auto_start: true`, `full-enablement target`. It must not contain `Start from safe defaults` or `keep sandbox disabled and explain the prerequisites`, and must not contain `{{SOWA_CLI}}`.
  - `README.md` contains `full-enablement target` and `enablement spec` and preserves all existing README tokens asserted by tests.

- [ ] **Step 1: Rewrite `skills/sowa-config/references/assessment.md`**

Replace the recommendation matrix and update the checklist/proposal/write protocol per the spec:
  - Keep the read-only assessment checklist (project root/git, existing config validation, `.gitignore`, compose files and slice-preflight rules, tracked status, env variable names, sandbox readiness, workflow artifacts, subagent shell timeout) and reframe the workflow-artifacts bullet as evidence of current usage/recorded decisions, not an opt-in question. Add checks for compose seeds, target-path git status, secret-bearing files, and non-git baseline scope.
  - Replace the conservative matrix with a `Full-enablement target` section using exact target values `worktree.enabled: true`, `sandbox.enabled: true` on Windows hosts, `compaction.mode: "auto"`, `compaction.method: "host"`, `execution.auto_start: true`, `subagents.shell_timeout.max_timeout_ms: 3600000` with `default_timeout_ms` chosen from observed command duration and ordered `rules`. State the deviation rule: every deviation needs an objective limitation or explicit owner decision with recorded reason.
  - Write the worktree, sandbox, compaction, execution, `worktree.copy`, shell-timeout, gap-classification, proposal-format, validation-handling, and write-protocol rules exactly as specified in spec section 1: seed-derived compose remediation with one owner question when no containerized services exist (owner-confirmed none → `sandbox.enabled: false` with recorded decision; needed → owner supplies images/ports/health service; never invent services or a dummy compose), tracked-dirty target blocker vs untracked agreed target file, non-git preflight skipped until after `git init`, validate before any commit (`CONFIG_MISSING_ENV` schema-valid and does not block commit), path-scoped commits of agreed paths only, `.env`/secret-bearing files never staged or committed, enablement spec persisted at `docs/superpowers/specs/YYYY-MM-DD-sowa-enablement-design.md`, and non-git baseline commit after validation with explicit included/excluded paths and owner-decline fallback.
  - Do not quote any forbidden phrase from the Interfaces block. Keep `1-2 task plan` and `compaction is skipped` exact.

- [ ] **Step 2: Rewrite `skills/sowa-config/SKILL.md`**

Update the workflow and hard rules per spec section 2:
  - Keep frontmatter `name`/`description` and the purpose/references structure; keep all existing required tokens listed in Interfaces.
  - Workflow: read-only assessment; build target configuration and classify gaps; ready path (propose exact target config, rationale, prerequisites, risks, follow-ups; ask `explicit confirmation`; preflight `.sowa/config.json`, write, validate with `{{SOWA_CLI}} config validate`, commit that path path-scoped only after validation); enablement path (propose inline `enablement spec` with exact file changes, target config, path-scoped commit plan, external prerequisites, acceptance checks; ask `explicit confirmation`; preflight target paths in git repos, persist spec at `docs/superpowers/specs/YYYY-MM-DD-sowa-enablement-design.md`, apply agreed SOWA-related changes, write `.sowa/config.json`, validate, then commit agreed paths path-scoped, with non-git `git init` and baseline commit after validation); report external machine prerequisites with exact commands without running them while keeping sandbox enabled; revise without writing if the user declines.
  - Hard rules: never write before `explicit confirmation`; after confirmation write `.sowa/config.json` and only agreed SOWA-related repo changes; preflight git status per agreed target path (tracked dirty blocker; untracked agreed target inspected then allowed; non-git skips preflight until after `git init`); never stage/commit `.env` or secret-bearing files including `worktree.copy` paths; validate before commit (`CONFIG_MISSING_ENV` schema-valid does not block); preserve unrelated content/settings; never store or print secrets and edit `.env` only for reserved keys when agreed; do not run installers, elevated `portproxy` commands, or slice lifecycle commands; do not amend/rewrite existing commits; keep two-space JSON/trailing newline and user-language reporting; keep existing `config validate` error handling.
  - Follow-up reporting section lists only remaining external prerequisites and unresolved blockers (WSL Podman, `{{SOWA_CLI}} portproxy install` reported not run, exported `${VAR}` names, unrelated dirty files blocking slice start, baseline-declined untracked spec), not config/compose commits already handled by the skill.
  - Do not include the forbidden phrases from the Interfaces block.

- [ ] **Step 3: Update `README.md` skill and `/sowa-init` documentation**

Update the `Configuring a Project with the sowa-config Skill` section and the `/sowa-init` paragraph:
  - Describe the full-enablement target, gap analysis, ready vs enablement-spec paths, inline enablement spec persisted at `docs/superpowers/specs/YYYY-MM-DD-sowa-enablement-design.md`, dirty-target preflight, validate-before-commit, path-scoped commits of agreed paths only (never unrelated dirty files or secret-bearing files), non-git baseline commit, and external prerequisites reported without running them.
  - Replace the stale "creates or updates only `.sowa/config.json`" statement and the `/sowa-init` "question" wording with the enablement-first workflow description.
  - Keep all existing README tokens asserted by `tests/skills/contracts.test.mjs` and `tests/commands/init-command.test.mjs`, including `sowa-config`, `config validate`, `ctx.skill.transform`, `subagents.shell_timeout`, `max_timeout_ms`, `default_timeout_ms`, `3600000`, `background: true`, `Code Mode`, `first matching rule`, `skills/sowa-config/references/schema.md`, `skills/sowa-config/references/assessment.md`, `explicit confirmation`, `Not verified`, `/sowa-init`, `ctx.command.transform`, `argument-less`, `fixed prompt`, `ignored`, `setup-time snapshot`, and `live OpenCode V2 host command discovery`. Add `full-enablement target` and `enablement spec`.

- [ ] **Step 4: Run `npm run check` and `npm test`; verify PASS.**

Expected: `sowa check-contracts: ok (6 agents, 1 skill, workflow.md)` and all existing tests pass. Existing tests confirm old tokens remain and references contain no `{{SOWA_CLI}}`.

- [ ] **Step 5: Commit** — `git add skills/sowa-config/SKILL.md skills/sowa-config/references/assessment.md README.md && git commit -m "docs(skills): rewrite sowa-config narrative for full enablement"`.

### Task 2: Contract guard and tests for the enablement narrative

**Files:**
- Modify: `scripts/check-contracts.mjs`
- Modify: `tests/skills/contracts.test.mjs`

**Interfaces:**
- Consumes: Task 1 skill content tokens and forbidden-phrase removals.
- Produces:
  - `export const SKILL_REQUIRED_TOKENS` extended with `'full-enablement target'` and `'enablement spec'` (existing tokens unchanged).
  - `SKILL_REFERENCE_REQUIRED_TOKENS['references/assessment.md']` extended with `'worktree.enabled: true'`, `'sandbox.enabled: true'`, `'compaction.mode: "auto"'`, `'execution.auto_start: true'`, and `'full-enablement target'` (existing tokens unchanged).
  - `export const SKILL_FORBIDDEN_PHRASES` with exact entries:
    ```js
    {
      'SKILL.md': [
        'write only `.sowa/config.json`',
        'do not edit `.gitignore`',
        'whether to enable worktree isolation and sandbox',
      ],
      'references/assessment.md': [
        'Start from safe defaults',
        'keep sandbox disabled and explain the prerequisites',
      ],
    }
    ```
  - Whitespace normalization: collapse runs of whitespace (`/\s+/g`) to one space and trim both file content and forbidden phrase before substring matching; error message `skills/sowa-config/<relative file>: forbidden phrase "<phrase>"` includes `forbidden phrase`, the path, and the phrase.
  - `checkContracts` checks forbidden phrases for every skill file listed in `SKILL_FORBIDDEN_PHRASES` and keeps existing required-token, missing-file, parse, hygiene, and `{{SOWA_CLI}}` checks unchanged.

- [ ] **Step 1: Write/update failing tests in `tests/skills/contracts.test.mjs`**

  - Import `SKILL_FORBIDDEN_PHRASES` and `SKILL_REQUIRED_TOKENS` from `../../scripts/check-contracts.mjs`.
  - Update `checkContracts reports missing required skill tokens` to iterate over `SKILL_REQUIRED_TOKENS` (using the existing `replaceSkillToken` helper) instead of the hard-coded three-token list, asserting path, `missing required token`, and token.
  - Add `checkContracts reports forbidden conservative phrases in skill markdown`: for each `[relFile, phrases]` of `Object.entries(SKILL_FORBIDDEN_PHRASES)` and each phrase, build a fixture, append `\n${phrase}\n` to `skills/sowa-config/${relFile}`, and assert an error includes `skills/sowa-config/${relFile}`, `forbidden phrase`, and the phrase.
  - Add `checkContracts normalizes whitespace when matching forbidden phrases`: append a line-wrapped `keep sandbox\n  disabled and explain the prerequisites` to a fixture's `skills/sowa-config/references/assessment.md` and a line-wrapped `whether to enable worktree\n  isolation and sandbox` to another fixture's `skills/sowa-config/SKILL.md`; assert each error includes the path and `forbidden phrase`.
  - Extend the `README documents the sowa-config skill and validation command` token list with `'full-enablement target'` and `'enablement spec'`.

- [ ] **Step 2: Run `npm test`; verify the new/updated tests fail** (missing new required tokens, forbidden phrase checks not reported, README tokens absent until implemented).

- [ ] **Step 3: Implement the guard in `scripts/check-contracts.mjs`**

  - Export `SKILL_REQUIRED_TOKENS` with the two new tokens; extend `SKILL_REFERENCE_REQUIRED_TOKENS['references/assessment.md']` with the five new tokens; add and export `SKILL_FORBIDDEN_PHRASES` exactly as specified.
  - Add `normalizeWhitespace = (text) => text.replace(/\s+/g, ' ').trim()` and, in the skills section after required-token checks, loop over `SKILL_FORBIDDEN_PHRASES` for each expected skill id: resolve the file path under `skills/<id>/`, skip if missing (missing-file checks already report it), read UTF-8, and when normalized content includes the normalized phrase push `skills/${id}/${relFile}: forbidden phrase "${phrase}"` to `errors`.
  - Keep existing required-token, reference-token, hygiene, and `{{SOWA_CLI}}`-in-reference behavior unchanged.

- [ ] **Step 4: Run `npm run check` and `npm test`; verify PASS.**

Expected: `sowa check-contracts: ok (6 agents, 1 skill, workflow.md)` and all tests pass, including new forbidden-phrase and whitespace-normalization tests.

- [ ] **Step 5: Commit** — `git add scripts/check-contracts.mjs tests/skills/contracts.test.mjs && git commit -m "test(skills): guard enablement-first sowa-config narrative"`.
