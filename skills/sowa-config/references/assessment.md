# SOWA Configuration Assessment and Proposal

Use this reference to assess a project read-only, choose recommendations, and
run the proposal, confirmation, validation, and write protocol. The validation
command is defined in `SKILL.md`.

## Read-Only Assessment Checklist

Do not create, edit, or delete files during assessment.

- **Project root and repository shape:** Find the nearest git root (for example
  from `.git` or `git rev-parse --show-toplevel`). If the project is not a git
  repository, find the nearest ancestor with `.sowa/config.json`, otherwise the
  current directory. Confirm whether the project is a monorepo; SOWA uses one
  configuration at the repository root even when packages live in
  subdirectories.
- **Existing configuration:** If `.sowa/config.json` exists, read it and
  inspect its current validation state with the validation command. Record the
  exact error if invalid. Distinguish schema or cross-field failures from
  `CONFIG_MISSING_ENV` (missing `${VAR}` environment variables).
- **`.gitignore`:** Check whether `.worktrees/` is present and committed in
  `.gitignore`. If isolation is enabled and it is missing, report the edit as a
  follow-up manual step; do not edit `.gitignore` yourself.
- **Compose files:** For the configured or candidate compose file, verify the
  path resolves inside the repository root to an existing regular file. Inspect
  for `extends:` or `include:` keys, `LOOPBACK_IP` outside comments, and UDP
  port lines using SOWA host-port tokens. Check that TCP host ports use exact
  `${SOWA_HOST_PORT_<numeric port 1..65535>:?<message>}` tokens without `$$`
  escaping or unbraced forms. Check any `.env` next to the compose file for
  reserved `LOOPBACK_IP`, `COMPOSE_PROJECT_NAME`, or `SOWA_HOST_PORT_*` keys.
  Report violations as follow-up fixes; do not edit those files.
- **Tracked status:** For worktree or sandbox enablement, check whether
  `.sowa/config.json` and the compose file are tracked at HEAD in the main
  working tree. An untracked or uncommitted file is a slice-start blocker that
  must be reported as a follow-up commit step.
- **Environment variable names:** Inspect `.env.example` or existing templates
  to identify required variable names. Ask the user for names that cannot be
  determined. Never print secret values or place secrets in the config.
- **Sandbox readiness:** Confirm Windows WSL Podman is available and the
  portproxy helper is installed and version-matching. Treat installing WSL
  Podman or the helper as external prerequisites and follow-up steps only; do
  not run installers or `portproxy` commands, and do not report helper status
  as part of `config validate`.
- **Workflow artifacts:** Inspect SOWA or Superpowers artifacts (specs, plans,
  stage framing, workflow rules, existing slice usage) to understand whether
  the team wants slice isolation, compaction automation, or auto-start
  execution.
- **Subagent shell timeout:** Inspect the repository for long-running command
  families (test suites, builds, end-to-end runs) and temporary background
  services that subagents start. Determine whether the default one-hour policy
  fits, whether a lower `max_timeout_ms` ceiling is appropriate, and whether
  ordered regex rules should assign explicit timeouts. Do not read or record
  secrets while inspecting command patterns.

## Recommendation Matrix

Start from safe defaults unless the project and user justify more:

- `worktree.enabled: false`
- `sandbox.enabled: false`
- `compaction.mode: "manual"`
- `compaction.method: "host"`
- `execution.auto_start: false`
- `subagents.shell_timeout.max_timeout_ms: 3600000`
- `subagents.shell_timeout.default_timeout_ms: 3600000`
- `subagents.shell_timeout.rules: []`

Recommend deviations only with observed evidence and explain why:

- **Worktree isolation:** Recommend `worktree.enabled: true` when the project
  uses SOWA slice lifecycle, has a git repository, can keep `.worktrees/` in
  `.gitignore`, can commit config and compose files at HEAD, and can start from
  a clean main working tree. For non-git projects, isolation cannot be enabled;
  recommend leaving worktree and sandbox disabled while compaction and
  execution still apply in place.
- **Sandbox:** Recommend `sandbox.enabled: true` only when worktree isolation is
  enabled, the project runs on Windows with WSL Podman, a compliant compose file
  exists or is planned, the portproxy helper can be installed, and required
  `${VAR}` environment variables can be provided. Otherwise keep sandbox
  disabled and explain the prerequisites.
- **Compaction mode:** Default to `"manual"`. For a 1-2 task plan, plan-gate
  compaction is skipped in every mode: `"manual"` does not ask the owner to
  compact small plans, and `"auto"` does not request host compaction for them.
  Recommend `"auto"` when the owner wants host compaction at workflow gates for
  larger plans and accepts host-dependent behavior. Recommend `"off"` only when
  the owner wants no compaction instruction or mention at gates. `method` stays
  `"host"`.
- **Auto-start execution:** Recommend `execution.auto_start: true` only when the
  user explicitly wants automatic execution after `plan_ready` compaction or
  after skipped compaction for a 1-2 task plan, and require
  `compaction.mode: "auto"`. State the risk that it removes the owner
  plan-approval and route-override pause after plan-gate compaction or skipped
  compaction, and that prompt injection after skipped compaction starts a new
  turn in the same session. It never applies to `slice_pass`.
- **Worktree copy:** Recommend `worktree.copy` only for untracked local files
  that are required inside worktrees; never copy secrets into git.
- **Subagent shell timeout ceiling:** Keep the default `max_timeout_ms: 3600000`
  unless the project needs a stricter ceiling; `max_timeout_ms` may only lower
  the fixed one-hour (`3600000` ms) ceiling and can never raise it.
  `default_timeout_ms` defaults to `max_timeout_ms` and must not exceed it.
- **Subagent shell timeout rules:** Recommend ordered regex rules under
  `subagents.shell_timeout.rules` only for known command families that need a
  different timeout from the default. Patterns match the full shell command
  string, the first matching rule wins, `flags` is limited to unique characters
  from `i`, `m`, and `s`, and every rule's `timeout_ms` must be an integer
  between `1` and `max_timeout_ms`. Keep patterns single-line and free of
  control characters.
- **Temporary background services:** The injected rule allows `background: true`
  only for long-running service or server commands with an explicit timeout
  selected by the same rule logic. Recommend explicit rules for known service
  command families when needed, and note that the host stops a background
  command at its timeout while subagents must not wait or poll it.

## Proposal Format

Present the proposal in the user's language and include:

1. A short summary of the chosen settings.
2. The exact proposed `.sowa/config.json` JSON block, pretty-printed with
   two-space indentation and a trailing newline.
3. Rationale for every non-default choice.
4. Prerequisites and risks.
5. Follow-up manual steps, including committing `.sowa/config.json` and the
   compose file at HEAD, keeping `.worktrees/` committed in `.gitignore`,
   starting from a clean main working tree, exporting required `${VAR}`
   environment variables, and installing the portproxy helper when needed.
6. A direct question asking for `explicit confirmation` before any write.

Do not write `.sowa/config.json` or any other file until the user provides
`explicit confirmation`.

## Validation Handling

Treat failures by category:

- **Schema, parse, unknown-key, type, or cross-field failure:** Report the exact
  error. Before writing, propose the corrected full file for confirmation. If
  validation fails after writing, do not claim success; fix mechanical mistakes,
  or re-propose semantic changes and request confirmation again.
- **`CONFIG_MISSING_ENV` or
  `sandbox.env.<key> references missing environment variable <NAME>`:** The
  configuration file is schema-valid. Do not rewrite or weaken the sandbox
  section. Keep the schema-valid file, report the missing variable as an
  external prerequisite, and ask whether to keep the sandbox enabled or
  configure the environment variable.
- **Validation cannot check slice-start preconditions:** Tracked status,
  `.gitignore`, clean tree, compose files and tokens, `.env` reserved keys, and
  portproxy helper status remain assessment findings and follow-up manual steps.

## Write Protocol

After `explicit confirmation`:

1. Create `.sowa/` only if it does not exist.
2. Create or update only `.sowa/config.json`.
3. For an existing configuration, preserve unrelated valid settings and apply
   the agreed changes; never overwrite unrelated settings silently.
4. Write pretty JSON with two-space indentation and a trailing newline.
5. Run the validation command from the project and report the written path,
   validation result, and remaining follow-up manual steps.
6. If the user declines or asks for changes, do not write; revise the proposal
   after further user input and request `explicit confirmation` again.
