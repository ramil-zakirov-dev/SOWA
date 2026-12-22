# SOWA Configuration Assessment and Proposal

Use this reference to assess a project read-only, build the target
configuration, classify gaps, and run the proposal, confirmation, validation,
and write protocol. The validation command is defined in `SKILL.md`.

## Read-Only Assessment Checklist

Do not create, edit, or delete files during assessment.

- **Project root and repository shape:** Find the nearest git root (for example
  from `.git` or `git rev-parse --show-toplevel`). If the project is not a git
  repository, find the nearest ancestor with `.sowa/config.json`, otherwise the
  current directory. Confirm whether the project is a monorepo; SOWA uses one
  configuration at the repository root even when packages live in
  subdirectories. Record whether the project is a git repository, because a
  non-git project needs `git init` and a baseline initial commit as part of the
  enablement path.
- **Existing configuration:** If `.sowa/config.json` exists, read it and
  inspect its current validation state with the validation command. Record the
  exact error if invalid. Distinguish schema or cross-field failures from
  `CONFIG_MISSING_ENV` (missing `${VAR}` environment variables). Preserve valid
  settings unrelated to proposed changes.
- **`.gitignore`:** Check whether `.worktrees/` is present and committed in
  `.gitignore`, and whether ignore rules cover secret-bearing local files and
  any `worktree.copy` paths. Missing rules are repository-change gaps with a
  concrete `.gitignore` remediation; preserve existing rules.
- **Compose files:** For the configured or candidate compose file, verify the
  path resolves inside the repository root to an existing regular file and is
  tracked at HEAD before slice start (`COMPOSE_NOT_TRACKED`). SOWA performs
  automatic compose derivation from the original compose, so assess the file
  against the supported compose subset: block-style compose with a top-level
  `services:` mapping, short and long TCP port syntax with numeric host and
  container ports `1..65535`, optional `127.0.0.1` or `0.0.0.0` host IP
  normalized to `127.0.0.1`, optional `/tcp`, and literal unique
  `container_name` matching `^[A-Za-z0-9][A-Za-z0-9_.-]*$` without
  interpolation whose derived `<projectName>-<value>` name is `<= 255`
  characters. Rejected constructs fail closed: anchors, aliases, and merge
  keys; flow-style for services, ports, or `container_name`; tab indentation in
  structural lines; multi-document markers; `extends:` and `include:`;
  `LOOPBACK_IP` outside comments; UDP, SCTP, or other non-TCP protocols; port
  ranges; ephemeral or container-only ports; dynamic port interpolation;
  unsupported host IPs or IPv6; malformed or out-of-position `SOWA_HOST_PORT`
  references; and invalid, duplicate, or too-long `container_name`. Verify the
  deterministic sibling `.sowa-compose.generated.yml` path is not the compose
  file itself, not in `worktree.copy`, not tracked, and not a pre-existing user
  file (`COMPOSE_DERIVED_PATH_CONFLICT`). No manual `.gitignore` entry is
  needed because SOWA manages local exclusion in the shared
  `<git-common-dir>/info/exclude`; the derived file and exclude machinery are
  never committed. Exact legacy `${SOWA_HOST_PORT_<port>:?<message>}` tokens
  are accepted only in published host-port position and normalized, so existing
  tokenized projects do not need migration; messages cannot contain quotes,
  backslashes, braces, dollar signs, or control characters. Inspect the
  compose-directory `.env` for the D1 policy only: `SOWA_HOST_PORT_*` is always
  rejected (`COMPOSE_DOTENV_MANAGED_KEY`), `COMPOSE_PROJECT_NAME` is rejected
  only when the original compose interpolates it outside comments, and
  `LOOPBACK_IP` is always allowed. Violations are repository-change gaps with
  concrete proposed file changes. Inspect service `image:` and `build:`
  metadata for the image policy. Without a `sandbox.pre_start` hook or a valid
  anchored digest pin, fail-closed image expressions (`:latest`, untagged,
  `dynamic`/`unsupported` metadata, malformed digest, empty tag, multiple
  colon) are repository-change gaps resolved by configuring `sandbox.pre_start`
  or pinning the image to a digest; they fail slice start or resume-restart
  with `SANDBOX_IMAGE_POLICY_VIOLATION`. Other mutable tags (for example
  `postgres:16`) are warning-level recommendations, not full-enablement gaps. A
  bare `build:` key is informational and not an executed build step. A failing
  pre-start hook fails slice start or resume-restart with
  `SANDBOX_PRE_START_FAILED`. `sandbox.allow_mutable_images: true` is an
  explicit owner deviation that downgrades fail-closed image expressions to
  warnings; it is never the full-enablement target.
- **Compose seeds:** Inspect existing compose files, Dockerfiles, devcontainer
  or service configuration, env templates or DSNs pointing to local services,
  and dev scripts invoking docker or podman. Derive compose remediation for a
  supported compose file only from these project facts or from services
  supplied by the owner. Never invent services, images, or ports, and never
  create a dummy compose file.
- **Tracked status and target-path git status:** For worktree or sandbox
  enablement, check whether `.sowa/config.json` and the compose file are tracked
  at HEAD in the main working tree. An untracked or uncommitted file is a
  repository-change gap resolved by the enablement path's path-scoped commit.
  For every proposed target path, inspect `git status --porcelain -- <paths>`:
  a tracked target with pre-existing modified or staged changes is a write
  blocker, while an untracked target file explicitly listed in the proposal or
  enablement spec may be inspected, updated, and committed.
- **Secret-bearing files:** Identify `.env`, `.env.local`, and any
  secret-bearing local files, including files intended for `worktree.copy`.
  Inspect only key names and never print secret values. Never stage or commit
  these files.
- **Non-git baseline scope:** For a non-git project, list the existing project
  files included in the baseline initial commit together with the agreed SOWA
  files, and list excluded paths explicitly (git-ignored files, `.env`,
  `.env.local`, and `worktree.copy` paths). If the owner declines the baseline
  commit, record that decision.
- **Environment variable names:** Inspect `.env.example` or existing templates
  to identify required variable names. Ask the user for names that cannot be
  determined. Never print secret values or place secrets in the config.
- **Sandbox readiness:** Confirm Windows WSL Podman is available and the
  portproxy helper is installed and version-matching. Treat installing WSL
  Podman or the helper as external prerequisites and follow-up steps only; do
  not run installers or `portproxy` commands, and do not report helper status
  as part of `config validate`. Missing WSL Podman, portproxy helper, or
  exported `${VAR}` values are external prerequisites and never disable the
  sandbox.
- **Workflow artifacts:** Inspect SOWA or Superpowers artifacts (specs, plans,
  stage framing, workflow rules, existing slice usage) as evidence of current
  usage and recorded owner decisions, not as a question of whether the team
  wants isolation, compaction automation, or auto-start execution.
- **Subagent shell timeout:** Inspect the repository for long-running command
  families (test suites, builds, end-to-end runs) and temporary background
  services that subagents start. Measure or estimate the project's typical
  command duration, determine whether a lower `max_timeout_ms` ceiling is
  appropriate, and whether ordered regex rules should assign explicit timeouts
  (`default_timeout_ms` and rule `timeout_ms` within `1..max_timeout_ms`). Do
  not read or record secrets while inspecting command patterns.

## Full-enablement Target

Start from the full-enablement target unless an objective limitation or an
explicit owner decision justifies a recorded deviation:

- `worktree.enabled: true`
- `sandbox.enabled: true` on Windows hosts (WSL Podman platform)
- `compaction.mode: "auto"`, `compaction.method: "host"`
- `execution.auto_start: true`
- `subagents.shell_timeout.max_timeout_ms: 3600000`, `default_timeout_ms`
  chosen for the project's typical command duration (using `3600000` only when
  no better value is observed), and ordered `rules` for observed command
  families and temporary background services

Deviation rule: every deviation from the target requires either an objective
limitation (a non-git project without an accepted `git init` remediation, or a
non-Windows host for the WSL Podman sandbox) or an explicit owner decision, and
the proposal must record the reason for each deviation. No capability is
disabled merely because a prerequisite is missing.

- **Worktree isolation:** Target `worktree.enabled: true` for git repositories.
  A non-git project is a repository-change gap with `git init`, `.gitignore`
  rules, and a baseline initial commit of the existing project files plus the
  agreed SOWA files (excluding git-ignored and secret-bearing files) as the
  proposed remediation; the enablement spec lists included and excluded paths
  explicitly. If the owner declines the baseline commit, keep worktree and
  sandbox disabled (cross-field requirement) and record the owner decision; the
  owner may instead make the baseline commit manually and then enable them.
  `.worktrees/` missing from `.gitignore`, untracked config or compose files,
  and untracked local files needed in worktrees are repository-change gaps, not
  reasons to disable isolation.
- **Sandbox:** Target `sandbox.enabled: true` on Windows hosts even when WSL
  Podman, the portproxy helper, or `${VAR}` environment values are not yet
  installed or exported; those are external prerequisites reported with exact
  commands and steps and do not disable the sandbox in the proposed
  configuration. SOWA performs automatic compose derivation from the original
  compose, so assess the compose file against the supported compose subset. A
  non-compliant compose file is a repository-change gap with a concrete
  remediation derived from existing project facts: existing compose files,
  Dockerfiles, devcontainer or service configuration, env templates or DSNs
  pointing to local services, and dev scripts invoking docker or podman. No
  manual compose rewriting is required: SOWA generates the deterministic
  sibling `.sowa-compose.generated.yml` automatically, and the derived file and
  exclude machinery are never committed. Compose-directory `.env` remediation
  follows D1: remove `SOWA_HOST_PORT_*` keys always
  (`COMPOSE_DOTENV_MANAGED_KEY`), remove `COMPOSE_PROJECT_NAME` only when the
  original compose interpolates it, and never require removing `LOOPBACK_IP` or
  an unused `COMPOSE_PROJECT_NAME`. The target keeps
  `sandbox.allow_mutable_images: false` and resolves image policy gaps with a
  `sandbox.pre_start` hook or digest-pinned images; an owner-approved
  `sandbox.allow_mutable_images: true` is an explicit owner deviation, never
  the full-enablement target. If the project has no compose file and no
  such seed, ask the owner once whether containerized services are needed: if
  the owner confirms none are needed, keep `sandbox.enabled: false` with the
  recorded owner decision (`no containerized services`); if services are
  needed, take the service list (images, ports, health service) from the owner
  and create a supported compose file. Never invent services, images, or
  ports, and never create a dummy compose file. On a non-Windows host the
  sandbox is objectively unavailable: keep `sandbox.enabled: false` with the
  platform reason recorded, while worktree, compaction, and execution still
  use the full-enablement target.
- **Compaction:** Target `compaction.mode: "auto"` with `compaction.method:
  "host"`. Explain the host-dependent behavior and the 1-2 task plan skip
  (plan-gate compaction is skipped for a 1-2 task plan in every mode).
  Recommend `"manual"` or `"off"` only on an explicit owner request.
- **Execution:** Target `execution.auto_start: true`. State once that it removes
  the owner plan-approval and route-override pause after `plan_ready`
  compaction (and after skipped compaction for a 1-2 task plan) and never
  applies to `slice_pass`; recommend `false` only on an explicit owner request.
- **Worktree copy:** Recommend paths only for untracked local files required
  inside worktrees; each path must exist as a regular file, be untracked at
  HEAD, and be git-ignored, otherwise slice start fails with
  `GIT_FILE_MISSING`, `COPY_TRACKED_AT_HEAD`, or `COPY_NOT_IGNORED`. Missing
  ignore rules are repository-change gaps. Secret-bearing local files (for
  example `.env.local`) may be listed in `worktree.copy` only when they are
  guaranteed git-ignored and untracked at HEAD; the config stores only the
  path, never the secret value, and these files are never staged or committed.
- **Subagent shell timeout:** Keep the fixed one-hour ceiling
  `max_timeout_ms: 3600000` unless the project needs a stricter ceiling. Rules
  assign timeouts within `1..max_timeout_ms` and are evaluated in order; with
  `default_timeout_ms: 3600000`, rules can only shorten the timeout. Lower
  `default_timeout_ms` to the project's typical command duration when the
  project wants rules to grant longer-than-default time to long-running
  command families and background services while keeping ordinary commands
  tighter; preserve the existing `max_timeout_ms`, `default_timeout_ms`, first
  matching rule, and `background: true` rules. Patterns match the full shell
  command string, the first matching rule wins, `flags` is limited to unique
  characters from `i`, `m`, and `s`, patterns stay single-line and free of
  control characters, and every rule's `timeout_ms` is an integer between `1`
  and `max_timeout_ms`.
- **Temporary background services:** The injected rule allows `background: true`
  only for long-running service or server commands with an explicit timeout
  selected by the same rule logic. Recommend explicit rules for known service
  command families when needed, and note that the host stops a background
  command at its timeout while subagents must not wait for or poll it.

## Gap Classification

Present gaps in three groups:

- **Repository-change gaps:** exact file changes the enablement path can apply
  after confirmation (for example `.gitignore` rules, a supported compose file,
  removal of rejected compose-directory `.env` keys under D1, image policy
  remediation via `sandbox.pre_start` or digest pinning, or a non-git baseline
  initial commit).
- **External/machine prerequisites:** exact commands or environment variable
  names the owner must provide on the machine (for example WSL Podman, the
  portproxy helper command, or exported `${VAR}` names).
- **Objective platform limitations:** recorded reasons a capability cannot be
  enabled on this host (for example a non-Windows host for the WSL Podman
  sandbox, or a declined non-git baseline commit).

No capability is disabled merely because a prerequisite is missing.

## Proposal Format

Present the proposal in the user's language and include:

1. A short summary of the target settings and classified gaps.
2. The exact proposed `.sowa/config.json` JSON block, pretty-printed with
   two-space indentation and a trailing newline.
3. Rationale for the target settings, including every deviation or exception
   and its recorded reason.
4. The enablement spec when repository changes are required: context, target
   configuration, gap classification, exact file-by-file changes, path-scoped
   commit plan with commit message, and external prerequisites.
5. Prerequisites and risks.
6. Follow-up manual steps, including remaining external machine prerequisites
   and unresolved blockers; config and compose commits already handled by the
   skill are not follow-up steps.
7. A direct question asking for `explicit confirmation` before any write.

Show the enablement spec inline in the proposal; no file is written before
confirmation.

## Validation Handling

Treat failures by category:

- **Schema, parse, unknown-key, type, or cross-field failure:** Report the exact
  error. Before writing, propose the corrected full file for confirmation. If
  validation fails after writing, do not claim success and do not commit; fix
  mechanical mistakes and re-validate, or re-propose semantic changes and
  request confirmation again.
- **`CONFIG_MISSING_ENV` or
  `sandbox.env.<key> references missing environment variable <NAME>`:** The
  configuration file is schema-valid. Keep the schema-valid file and report the
  missing variable as an external prerequisite; do not automatically rewrite or
  weaken the sandbox section. A commit is allowed with the sandbox kept enabled
  and the missing variable reported. Disabling the sandbox requires a separate
  explicit owner decision and a re-confirmed configuration change.
- **Validation cannot check slice-start preconditions:** Tracked status,
  `.gitignore`, clean tree, compose file existence and the supported compose
  subset, compose image policy and `sandbox.pre_start` hook execution,
  derived-path conflicts, compose-directory `.env` policy, and portproxy helper
  status remain assessment findings; repository-level ones are resolved by the
  enablement path before validation, and machine-level ones remain follow-up
  steps.

## Write Protocol

Applies to both the ready path and the enablement path. After
`explicit confirmation`:

1. **Git preflight:** If the project is already a git repository, preflight
   every agreed target path with `git status --porcelain -- <paths>`. A tracked
   target path with pre-existing modified or staged changes is a blocker: do
   not overwrite or commit it and report it to the owner to commit, stash, or
   resolve explicitly. An existing untracked target file (`??`) explicitly
   listed in the confirmed proposal or enablement spec (for example an
   untracked `.sowa/config.json` or compose file) may be updated and committed
   after inspecting its current content and preserving unrelated settings; if
   its content conflicts with the proposed change beyond what the proposal
   covered, report a blocker instead of overwriting. Unrelated dirty or
   untracked files are never committed and are reported as a slice-start
   blocker when worktree isolation is enabled. A non-git project has no git
   preflight until after `git init`.
2. **Apply agreed changes:** Create or update `.gitignore` when agreed
   (preserving existing rules and adding `.worktrees/` and ignore rules for
   secret-bearing files), create `.sowa/` if needed, write `.sowa/config.json`,
   and apply only the agreed SOWA-related repository changes from the
   enablement spec (for example a supported compose file, removal of only
   rejected compose-directory `.env` keys under D1, and the enablement spec
   file). Never add `.sowa-compose.generated.yml` or local exclude machinery to
   a commit plan. In the enablement path, persist the spec at
   `docs/superpowers/specs/YYYY-MM-DD-sowa-enablement-design.md` (using a
   non-colliding suffix when the file already exists). In the ready path only
   `.sowa/config.json` is written. Preserve unrelated valid settings from an
   existing config and apply the agreed changes; never overwrite unrelated
   settings silently. Write pretty JSON with two-space indentation and a
   trailing newline. Edit compose-directory `.env` only to remove
   `SOWA_HOST_PORT_*` keys (always rejected) or `COMPOSE_PROJECT_NAME` when the
   original compose interpolates it; never remove `LOOPBACK_IP` or an unused
   `COMPOSE_PROJECT_NAME`; never print secret values; never stage or commit
   `.env`.
3. **Validate before any commit:** Run `config validate` from the project
   before any commit. On a schema, parse, or cross-field failure, do not
   commit; fix mechanical mistakes and re-validate, or re-propose semantic
   changes for confirmation. `CONFIG_MISSING_ENV` means the file is
   schema-valid: a commit is allowed with the sandbox kept enabled and the
   missing variable reported.
4. **Non-git baseline commit:** For a non-git project, only after validation
   passes (or only `CONFIG_MISSING_ENV` remains), run `git init` and create one
   baseline initial commit of the existing project files plus the agreed SOWA
   files (`.sowa/config.json`, compose file, `.gitignore`, enablement spec),
   excluding git-ignored and secret-bearing files listed explicitly in the
   spec. The generated `.sowa-compose.generated.yml` derived file and local
   exclude machinery are never committed. Excluded secret-bearing files (for
   example `.env`, `.env.local`, and files listed in `worktree.copy`) are never
   staged or committed. If the owner declined the baseline commit, do not run
   `git init` or commit, keep worktree and sandbox disabled with the recorded
   owner decision, and report the spec file as untracked; the owner may instead
   make the baseline commit manually and then enable them.
5. **Path-scoped commits:** For a git repository, commit only the agreed paths
   path-scoped (`git add -- <paths>` and `git commit -m <message> -- <paths>`):
   `.sowa/config.json` in the ready path, or the agreed SOWA files in the
   enablement path. Never `.env`, other secret-bearing files, the generated
   derived file, local exclude machinery, or unrelated paths. Preserve
   unrelated content and settings; never print or store secret values; report
   validation results and remaining external prerequisites. If a commit fails
   (hook, identity, or conflict), report the exact error and do not claim
   success, leave the agreed files modified, do not amend or rewrite history,
   and report the failed commit as a follow-up blocker.
6. **Decline or change request:** If the user declines or asks for changes, do
   not write; revise the proposal after further user input and request
   `explicit confirmation` again.
