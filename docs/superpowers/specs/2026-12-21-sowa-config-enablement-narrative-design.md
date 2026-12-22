# SOWA Config Skill Enablement Narrative Design

## Context and Intent

The `sowa-config` skill currently steers the agent toward the most conservative
configuration: `skills/sowa-config/references/assessment.md` starts from "safe
defaults" with `worktree.enabled: false`, `sandbox.enabled: false`,
`compaction.mode: "manual"`, and `execution.auto_start: false`, and tells the
agent to keep worktree/sandbox disabled when prerequisites are missing.
`skills/sowa-config/SKILL.md` forbids editing any project file except
`.sowa/config.json` and turns every missing prerequisite into a follow-up manual
step, and it asks the user whether to enable isolation and sandbox instead of
proposing how to enable them.

In a real consumer project this produced a recommendation that disabled
worktree isolation and sandbox and skipped automatic compaction even though the
project could reach full SOWA usage with one-time repository changes. The owner
wants the skill to use SOWA at maximum: assess the project for gaps against a
full-enablement target, propose how to close those gaps with a one-time
enablement spec when repository changes are required, and create the target
configuration directly when the project is already ready. Disabling a capability
is allowed only for an objective platform limitation or an explicit owner
decision, never as a default reaction to missing prerequisites.

This is a single isolated slice of SOWA; stage framing is not applicable (no
multi-slice stage). Spec and plan documents remain untracked under `docs/`;
task commits include only the files listed in each task.

## Goals

- Replace the conservative recommendation matrix in
  `skills/sowa-config/references/assessment.md` with a full-enablement target:
  `worktree.enabled: true`, `sandbox.enabled: true` on Windows hosts (the WSL
  Podman platform; missing WSL Podman, portproxy helper, or environment values
  are external prerequisites, not reasons to disable), `compaction.mode:
  "auto"`, `compaction.method: "host"`, `execution.auto_start: true`, and
  `subagents.shell_timeout` tuned to the project's observed command families
  and temporary background services.
- Make the assessment a gap analysis against that target: every gap is
  classified as a repository-change gap, an external/machine prerequisite, or
  an objective platform limitation, and each has a concrete remediation.
- Split the skill workflow into two paths:
  - Ready project (no repository-change gaps): propose the exact target
    configuration, rationale, prerequisites, risks, and follow-ups; ask for
    `explicit confirmation`; preflight `.sowa/config.json`, write it, validate
    it, and commit that path path-scoped only after validation.
  - Repository-change gaps exist: propose a one-time enablement spec inline
    with exact file changes, target configuration, commit plan, and external
    prerequisites; ask for `explicit confirmation`; after confirmation persist
    the spec to `docs/superpowers/specs/YYYY-MM-DD-sowa-enablement-design.md`,
    apply the agreed SOWA-related project changes, write `.sowa/config.json`,
    validate the config, commit the agreed paths path-scoped only after
    validation, and report remaining external prerequisites.
- Allow the skill, after `explicit confirmation`, to make and commit the
  agreed SOWA-related repository changes (for example `.gitignore`
  `.worktrees/` entry, a compliant compose file, removal of reserved `.env`
  keys, the enablement spec, and `git init` plus a baseline commit for a
  non-git project) in addition to `.sowa/config.json`. Commits are path-scoped
  to the agreed files, require clean target paths and successful validation,
  and never include unrelated dirty files or secret-bearing files. Keep
  machine-level installers, elevated `portproxy` commands, slice lifecycle
  commands, and secret values out of the skill's automatic actions.
- Guard the new narrative in `scripts/check-contracts.mjs` and tests, and
  document it in `README.md`.
- Keep the configuration schema, validator semantics, plugin behavior,
  `agents/`, `rules/workflow.md`, and `subagents.shell_timeout` mechanics
  unchanged.

## Non-Goals

- Changing `.sowa/config.json` schema, defaults, validation rules, plugin
  policy resolution, or invalid-config fallback behavior.
- Changing `rules/workflow.md`, `agents/`, `index.js`, or the `/sowa-init`
  command contract.
- Installing WSL/Podman or running elevated `portproxy` commands
  automatically; the skill reports exact commands and keeps the sandbox
  enabled.
- Storing secrets in `.sowa/config.json` or printing secret values from `.env`
  files.
- Modifying the SOWA repository's own `.sowa/config.json`.

## Constraints and Verified Facts

- Skill content lives in `skills/sowa-config/SKILL.md` with `{{SOWA_CLI}}`
  substitution; references `skills/sowa-config/references/schema.md` and
  `skills/sowa-config/references/assessment.md` must not contain `{{SOWA_CLI}}`
  (guarded by `scripts/check-contracts.mjs`).
- Current contract guard enforces `SKILL_REQUIRED_TOKENS` (`{{SOWA_CLI}}`,
  `config validate`, `.sowa/config.json`, `references/schema.md`,
  `references/assessment.md`, `explicit confirmation`, `references missing
  environment variable`, `subagents.shell_timeout`) and
  `SKILL_REFERENCE_REQUIRED_TOKENS` for `references/assessment.md` (`1-2 task
  plan`, `compaction is skipped`, `subagents.shell_timeout`, `max_timeout_ms`,
  `default_timeout_ms`, `background: true`).
- `config validate` validates only the configuration file. Slice-start
  preconditions remain assessment findings: repository-level ones (tracking of
  config/compose, `.worktrees/` in `.gitignore`, compose tokens, reserved `.env`
  keys) are resolved by the enablement path applying and path-scoped committing
  the agreed changes, while machine-level ones (WSL Podman, portproxy helper,
  exported environment variables) remain follow-up steps. The clean-tree
  precondition means unrelated dirty files are never committed and are reported
  as a slice-start blocker. A non-git project needs `git init` plus a baseline
  initial commit of the existing project files (excluding git-ignored and
  secret-bearing files) so `HEAD` exists and contains the project code before
  config/compose can be tracked; committing only the agreed config/compose
  files would leave sources untracked and break slice start.
- Cross-field rules: `sandbox.enabled: true` requires `worktree.enabled: true`;
  `execution.auto_start: true` requires `compaction.mode: "auto"`.
- `sandbox.runtime` accepts only `"wsl-podman"`; the sandbox requires Windows
  with WSL Podman and cannot be enabled on a non-Windows host.
- `subagents.shell_timeout.max_timeout_ms` has a fixed ceiling of `3600000` ms
  that a project may only lower; `default_timeout_ms` and every rule
  `timeout_ms` cannot exceed `max_timeout_ms`.
- `CONFIG_MISSING_ENV` handling must keep a schema-valid sandbox configuration
  and report the missing environment variable; the skill never automatically
  rewrites or weakens the sandbox section in reaction to `CONFIG_MISSING_ENV`.
  Disabling the sandbox requires a separate explicit owner decision and a
  re-confirmed configuration change.
- For a 1-2 task plan, plan-gate compaction is skipped in every compaction
  mode; `execution.auto_start: true` injects the execution prompt directly
  after turn success without host compaction, and never applies to `slice_pass`.
- Permanent checks: `npm run check` and `npm test` (`AGENTS.md`). No install,
  lint, typecheck, build, integration, or CI commands.
- `docs/` is untracked in the working tree; spec and plan files stay untracked
  and task commits include only the files listed in each task.

## Approaches Considered

- **Enablement-first skill with project changes (chosen, owner decision):** the
  skill targets full SOWA usage, diagnoses gaps, and either writes the config
  directly or proposes and applies a one-time enablement spec with the
  repository changes. This matches the owner's expectation that project
  adjustments are made once and subsequent work runs on the configured setup.
- **Config-only skill with a spec for gaps:** rejected because it leaves the
  project in a half-configured state and forces a separate pass for one-time
  changes the setup flow is expected to perform.
- **Maximal config with manual follow-ups only:** rejected because it
  reproduces the original problem where capabilities stay disabled until
  manual work is done.
- **Automatic machine-level setup (installers, elevated portproxy):** rejected
  because these actions require elevation or reboots and are outside
  repository configuration; they stay explicit external prerequisites while
  the sandbox remains enabled in the configuration.

## Design

### 1. Full-enablement target and gap analysis (`references/assessment.md`)

- Replace the "Start from safe defaults" recommendation matrix with a
  **Full-enablement target** section stating the target values:
  - `worktree.enabled: true`;
  - `sandbox.enabled: true` on Windows hosts (WSL Podman platform);
  - `compaction.mode: "auto"`, `compaction.method: "host"`;
  - `execution.auto_start: true`;
  - `subagents.shell_timeout.max_timeout_ms: 3600000`,
    `default_timeout_ms` chosen for the project's typical command duration
    (using `3600000` only when no better value is observed), and ordered
    `rules` for observed command families and temporary background services.
- State the deviation rule: start from the target; every deviation requires
  either an objective limitation (non-git project without an accepted
  `git init` remediation, non-Windows host for the WSL Podman sandbox) or an
  explicit owner decision, and the proposal must record the reason for each
  deviation.
- Reframe the existing workflow-artifacts checklist item: existing SOWA or
  Superpowers artifacts, specs, plans, and slice usage are evidence of current
  usage and recorded owner decisions, not a question of whether the team wants
  isolation, compaction automation, or auto-start execution.
- **Worktree isolation:** target `enabled: true` for git repositories. A
  non-git project is a repository-change gap with `git init`, `.gitignore`
  rules, and a baseline initial commit of the existing project files plus the
  agreed SOWA files (excluding git-ignored and secret-bearing files) as the
  proposed remediation; the spec lists included and excluded paths explicitly.
  If the owner declines the baseline commit, disable worktree and sandbox
  (cross-field requirement) and record the owner decision; the owner may
  instead make the baseline commit manually and then enable them. `.worktrees/`
  missing from `.gitignore`, untracked config/compose files, and untracked
  local files needed in worktrees are repository-change gaps, not reasons to
  disable isolation.
- **Sandbox:** target `enabled: true` on Windows hosts even when WSL Podman,
  the portproxy helper, or `${VAR}` environment values are not yet installed or
  exported; those are external prerequisites reported with exact
  commands/steps and do not disable the sandbox in the proposed configuration.
  A non-compliant compose file (host-port tokens
  `${SOWA_HOST_PORT_<numeric port>:?<message>}`, no `extends:`/`include:`, no
  `LOOPBACK_IP` outside comments, no UDP host-port tokens, no reserved keys in
  an adjacent `.env`) is a repository-change gap with a concrete file change
  derived from existing project facts: existing compose files, Dockerfiles,
  devcontainer or service configuration, env templates or DSNs pointing to
  local services, and dev scripts invoking docker or podman. If the project
  has no compose file and no such seed, ask the owner once whether
  containerized services are needed: if the owner confirms none are needed,
  keep `sandbox.enabled: false` with the recorded owner decision (`no
  containerized services`); if services are needed, take the service list
  (images, ports, health service) from the owner and create a compliant compose
  file. Never invent services, images, or ports, and never create a dummy
  compose file. On a non-Windows host, the sandbox is objectively unavailable:
  keep `sandbox.enabled: false` with the platform reason recorded, while
  worktree, compaction, and execution still use the full-enablement target.
- **Compaction:** target `mode: "auto"` with `method: "host"`. Explain the
  host-dependent behavior and the 1-2 task plan skip (`compaction is skipped`
  for 1-2 task plans in every mode); recommend `"manual"` or `"off"` only on
  an explicit owner request.
- **Execution:** target `auto_start: true`. State once that it removes the
  owner plan-approval and route-override pause after `plan_ready` compaction
  (and after skipped compaction for a 1-2 task plan) and never applies to
  `slice_pass`; recommend `false` only on an explicit owner request.
- **Worktree copy:** recommend paths only for untracked local files required
  inside worktrees; each path must exist as a regular file, be untracked at
  HEAD, and be git-ignored, otherwise slice start fails with `GIT_FILE_MISSING`,
  `COPY_TRACKED_AT_HEAD`, or `COPY_NOT_IGNORED`. Missing ignore rules are
  repository-change gaps. Secret-bearing local files (for example
  `.env.local`) may be listed in `worktree.copy` only when they are guaranteed
  git-ignored and untracked at HEAD; the config stores only the path, never the
  secret value, and these files are never staged or committed.
- **Subagent shell timeout:** keep the fixed one-hour ceiling `max_timeout_ms:
  3600000` unless the project needs a stricter ceiling. Rules assign timeouts
  within `1..max_timeout_ms` and are evaluated in order; with
  `default_timeout_ms: 3600000` rules can only shorten the timeout. Lower
  `default_timeout_ms` to the project's typical command duration when the
  project wants rules to grant longer-than-default time to long-running command
  families and background services while keeping ordinary commands tighter;
  preserve the existing `max_timeout_ms`, `default_timeout_ms`,
  `first matching rule`, and `background: true` rules.
- **Gap classification:** present gaps in three groups — repository-change
  gaps (with exact file changes), external/machine prerequisites (with exact
  commands or environment variable names), and objective platform limitations
  (with recorded reason). No capability is disabled merely because a
  prerequisite is missing.
- **Proposal format:** update to include a summary of target settings and
  gaps, the exact proposed `.sowa/config.json` JSON block, rationale for target
  settings and every deviation/exception, the enablement spec when repository
  changes are required (context, target configuration, gap classification,
  exact file-by-file changes, path-scoped commit plan with commit message, and
  external prerequisites), prerequisites and risks, follow-up manual steps, and
  a direct `explicit confirmation` question. The enablement spec is shown
  inline in the proposal; no file is written before confirmation.
- **Validation handling:** unchanged; keep the rule that `CONFIG_MISSING_ENV`
  / `references missing environment variable <NAME>` keeps the schema-valid
  file and reports the missing variable without automatically weakening the
  sandbox section. Disabling the sandbox requires a separate explicit owner
  decision and a re-confirmed configuration change.
- **Write protocol:** applies to both the ready and enablement paths. After
  `explicit confirmation`:
  1. If the project is already a git repository, preflight every agreed target
     path with `git status --porcelain -- <paths>`. A tracked target path with
     pre-existing modified or staged changes is a blocker: do not overwrite or
     commit it and report it to the owner to commit, stash, or resolve
     explicitly. An existing untracked target file (`??`) explicitly listed in
     the confirmed proposal or enablement spec (for example an untracked
     `.sowa/config.json` or compose file) may be updated and committed after
     inspecting its current content and preserving unrelated settings; if its
     content conflicts with the proposed change beyond what the proposal
     covered, report a blocker instead of overwriting. Unrelated dirty or
     untracked files are never committed and are reported as a slice-start
     blocker when worktree isolation is enabled. A non-git project has no git
     preflight until after `git init`.
  2. Create or update `.gitignore` when agreed (preserving existing rules,
     adding `.worktrees/` and ignore rules for secret-bearing files), create
     `.sowa/` if needed, write `.sowa/config.json`, and apply only the agreed
     SOWA-related repository changes from the enablement spec (for example a
     compliant compose file, removal of reserved `.env` keys, and the
     enablement spec file). In the enablement path, persist the spec at
     `docs/superpowers/specs/YYYY-MM-DD-sowa-enablement-design.md` (using a
     non-colliding suffix when the file already exists). In the ready path
     only `.sowa/config.json` is written.
  3. Run `config validate` before any commit. On a schema, parse, or
     cross-field failure, do not commit; fix mechanical mistakes and
     re-validate, or re-propose semantic changes for confirmation.
     `CONFIG_MISSING_ENV` means the file is schema-valid: a commit is allowed
     with the sandbox kept enabled and the missing variable reported.
  4. For a non-git project, only after validation passes (or only
     `CONFIG_MISSING_ENV` remains), run `git init` and create one baseline
     initial commit of the existing project files plus the agreed SOWA files
     (`.sowa/config.json`, compose file, `.gitignore`, enablement spec),
     excluding git-ignored and secret-bearing files listed explicitly in the
     spec. Excluded secret-bearing files (for example `.env`, `.env.local`,
     and files listed in `worktree.copy`) are never staged or committed. If the
     owner declined the baseline commit, do not run `git init` or commit, keep
     worktree and sandbox disabled with the recorded owner decision, and report
     the spec file as untracked; the owner may instead make the baseline commit
     manually and then enable them.
  5. For a git repository, commit only the agreed paths path-scoped (`git add
     -- <paths>` and `git commit -m <message> -- <paths>`): `.sowa/config.json`
     in the ready path, or the agreed SOWA files in the enablement path. Never
     `.env` or other secret-bearing files, and never unrelated paths. Preserve
     unrelated content and settings; never print or store secret values;
     report validation results and remaining external prerequisites.

### 2. Skill workflow and hard rules (`SKILL.md`)

- Replace the conservative questioning step with a directive to propose the
  **full-enablement target** and, when gaps exist, the concrete remediation.
- Workflow:
  1. Assess the project read-only using the existing checklist in
     `references/assessment.md`.
  2. Build the target configuration and classify every gap.
  3. Ready path (no repository-change gaps): propose the exact target
     configuration with rationale, prerequisites, risks, and follow-up manual
     steps; ask for `explicit confirmation`; after confirmation preflight
     `.sowa/config.json` for pre-existing git changes, write it, validate it
     with `{{SOWA_CLI}} config validate`, and commit that path path-scoped only
     after validation.
  4. Enablement path (repository-change gaps exist): propose a one-time
     enablement spec inline with exact file-by-file repository changes, the
     target configuration, a path-scoped commit plan, external prerequisites,
     and acceptance checks; ask for `explicit confirmation`; after confirmation
     preflight the agreed target paths for pre-existing git changes when the
     project is a git repository, persist the spec to
     `docs/superpowers/specs/YYYY-MM-DD-sowa-enablement-design.md`, apply the
     agreed SOWA-related repository changes, write `.sowa/config.json`,
     validate the config, and only then commit the agreed paths path-scoped
     (for a non-git project, `git init` and the baseline initial commit happen
     after validation), reporting remaining external prerequisites.
  5. Report external machine prerequisites with exact commands (for example
     `{{SOWA_CLI}} portproxy install`) without running them; keep the sandbox
     enabled in the configuration.
  6. If the user declines or requests changes, do not write; revise the
     proposal and ask for `explicit confirmation` again.
- Hard rules:
  - Never write any file before `explicit confirmation`. After confirmation,
    write `.sowa/config.json` and only the agreed SOWA-related repository
    changes from the enablement spec; in the enablement path commit only those
    agreed paths path-scoped and never commit unrelated dirty files.
  - Before writing in a git repository, check `git status` for every agreed
    target path: a tracked target with pre-existing modified or staged changes
    is a blocker that must be reported to the owner and not overwritten or
    committed; an untracked target file explicitly listed in the confirmed
    proposal may be updated and committed only after inspecting its content and
    preserving unrelated settings. A non-git project has no git preflight until
    after `git init`.
  - Never stage or commit `.env` or any other secret-bearing file (including
    files listed in `worktree.copy`); edits to remove reserved `.env` keys
    remain uncommitted follow-ups.
  - Validate `.sowa/config.json` before committing; never commit a config that
    fails schema validation (`CONFIG_MISSING_ENV` is schema-valid and does not
    block a commit).
  - Preserve unrelated file content and existing valid configuration settings.
  - Never store secrets in `.sowa/config.json`; use `${VAR}` templates and
    report required environment variable names instead of values; never print
    secret values; edit `.env` only to remove reserved `LOOPBACK_IP`,
    `COMPOSE_PROJECT_NAME`, or `SOWA_HOST_PORT_*` keys when agreed.
  - Do not run installers, elevated `portproxy` commands, or slice lifecycle
    commands; report them as external prerequisites. Do not amend or rewrite
    existing commits.
  - Keep the existing `config validate` error handling for schema failures and
    `CONFIG_MISSING_ENV`, the two-space JSON formatting, and the user's
    language reporting rule.
- Preserve all existing required skill tokens and add the new narrative
  phrases used by the contract guard.

### 3. Contract guard and tests (`scripts/check-contracts.mjs`, tests)

- Extend `SKILL_REQUIRED_TOKENS` with `full-enablement target` and
  `enablement spec`.
- Extend `SKILL_REFERENCE_REQUIRED_TOKENS['references/assessment.md']` with
  `worktree.enabled: true`, `sandbox.enabled: true`,
  `compaction.mode: "auto"`, `execution.auto_start: true`, and
  `full-enablement target`.
- Add forbidden-phrase guards for removed conservative instructions: reject
  `Start from safe defaults` and `keep sandbox disabled and explain the
  prerequisites` in `references/assessment.md`, and reject the old write-scope
  and opt-in questioning phrases in `SKILL.md` (``write only
  `.sowa/config.json` ``, ``do not edit `.gitignore` ``, and `whether to
  enable worktree isolation and sandbox`), with actionable contract errors and
  tests. Normalize whitespace (collapse runs of whitespace to a single space)
  in both the file content and the forbidden phrase before matching so line
  wrapping cannot bypass the guard; include a line-wrapped fixture test.
- Update `tests/skills/contracts.test.mjs` to cover the new required tokens
  and forbidden phrases through the existing fixture helpers.
- Update `README.md`'s `sowa-config` section, the `/sowa-init` paragraph (which
  still mentions the old question step), and the write-scope statement to
  describe the enablement-first behavior, the ready vs enablement-spec paths,
  and the expanded post-confirmation write scope, keeping existing README
  contract tokens intact.

## Failure Handling Summary

| Situation | Behavior |
|---|---|
| Project already ready for the full target | Skill proposes the exact target config with rationale, prerequisites, risks, and follow-ups; after `explicit confirmation` preflights `.sowa/config.json`, writes it, validates it, and commits that path path-scoped only after validation. |
| Repository-change gaps exist | Skill proposes an inline enablement spec with exact file changes, commit plan, and target config; after `explicit confirmation` persists the spec at `docs/superpowers/specs/YYYY-MM-DD-sowa-enablement-design.md`, applies the agreed SOWA-related changes, writes `.sowa/config.json`, validates before any commit, commits the agreed paths path-scoped only after validation (non-git: `git init` + baseline initial commit after validation), and reports remaining external prerequisites. |
| Windows project without compose file or container services | Derive compose remediation from existing project facts when seeds exist; if none exist, ask the owner once: confirmed no services → `sandbox.enabled: false` with the recorded owner decision; services needed → owner supplies images/ports/health service and the skill creates a compliant compose file. Never invent services or create a dummy compose. |
| Non-git project | Propose `git init`, `.gitignore`, and a baseline initial commit of existing project files plus agreed SOWA files (excluding git-ignored and secret-bearing files, listed explicitly in the spec); if the owner declines the baseline commit, keep worktree and sandbox disabled with the recorded owner decision and report the enablement spec file as untracked while compaction and execution stay at the target; the owner may instead make the baseline commit manually and then enable them. |
| Tracked agreed target path has pre-existing modified/staged changes | Blocker: skill does not overwrite or commit it; report the path to the owner to commit, stash, or resolve explicitly. Unrelated dirty files are never committed and block slice start when worktree isolation is enabled. |
| Existing untracked agreed target file listed in the confirmed proposal | Skill inspects its content, preserves unrelated settings, and updates/commits it as an agreed path; if the content conflicts with the proposed change beyond the proposal, report a blocker instead of overwriting. |
| Secret-bearing file (`.env`, `.env.local`, `worktree.copy` path) | Never staged or committed; reserved-key `.env` edits remain uncommitted follow-ups; never print secret values. |
| Git commit fails (hook, identity, conflict) | Report the exact error and do not claim success; leave the agreed files modified, do not amend or rewrite history, and report the failed commit as a follow-up blocker. |
| Non-Windows host | Sandbox is objectively unavailable; keep `sandbox.enabled: false` with the platform reason recorded; keep worktree, compaction, and execution at the target. |
| WSL Podman, portproxy helper, or env variables missing | Keep the sandbox enabled in the config; report exact prerequisite commands or variable names as follow-up manual steps. |
| `config validate` reports `CONFIG_MISSING_ENV` | Keep the schema-valid config unchanged; report the missing variable as an external prerequisite; commit is allowed with sandbox enabled; disabling the sandbox requires a separate explicit owner decision and re-confirmation. |
| User declines or requests changes | No files written; revise the proposal after further user input and ask for `explicit confirmation` again. |
| Validation fails after writing | Do not commit; report the exact error and do not claim success; fix mechanical mistakes and re-validate, or re-propose semantic changes for confirmation; commit only after validation passes (or only `CONFIG_MISSING_ENV` remains). |
| Existing invalid `.sowa/config.json` | Diagnose the exact validation error, propose the corrected full file, and write only after confirmation. |

## Acceptance Criteria

1. `skills/sowa-config/SKILL.md` describes the full-enablement target, gap
   analysis, ready and enablement-spec paths, the inline spec persisted at
   `docs/superpowers/specs/YYYY-MM-DD-sowa-enablement-design.md`, dirty-target
   preflight (tracked dirty blocker vs untracked agreed target; skipped before
   `git init` for non-git), validate-before-commit ordering, path-scoped
   commits of agreed paths only after validation (never unrelated dirty files,
   `.env`, or other secret-bearing files), non-git baseline commit after
   validation, expanded write scope for agreed SOWA-related repository
   changes, and external machine prerequisites reported without running them;
   it preserves all existing required tokens.
2. `skills/sowa-config/references/assessment.md` replaces the safe-defaults
   matrix with the full-enablement target and deviation rule, classifies gaps
   into repository-change gaps, external prerequisites, and objective platform
   limitations with concrete remediations, defines seed-derived compose
   remediation with owner confirmation when no containerized services exist
   (never inventing services or dummy compose files), and updates the proposal
   format and write protocol including dirty-target preflight, validate-before-
   commit ordering, path-scoped commits, non-git baseline commit, and spec
   persistence while preserving all existing required tokens.
3. `scripts/check-contracts.mjs` enforces the new skill/reference tokens and
   rejects the removed safe-defaults/keep-disabled phrases in
   `references/assessment.md` and the old write-scope and opt-in questioning
   phrases in `SKILL.md`, with tests covering the new guard behavior.
4. `README.md` documents the enablement-first `sowa-config` behavior, including
   the `/sowa-init` paragraph and expanded write scope, and keeps all existing
   README contract tokens.
5. `npm run check` and `npm test` pass; no changes to `.sowa/config.json`
   schema or validator, plugin behavior, `agents/`, `rules/workflow.md`,
   `index.js`, or the SOWA repository's own `.sowa/config.json`.
