---
name: SOWA Configuration
description: Set up, configure, enable, review, or fix SOWA in a project, including worktree isolation, WSL Podman sandbox, compaction policy, auto-start execution, and subagent shell timeout policy.
---

# SOWA Configuration

Configure the whole `.sowa/config.json` for a project across all five sections:
`worktree` isolation, `sandbox` (WSL Podman), `compaction` policy,
`execution` auto-start, and `subagents.shell_timeout` policy for every loaded
subagent prompt.

Read `references/schema.md` for the complete configuration contract and
`references/assessment.md` for the read-only assessment checklist, the
full-enablement target, gap classification, proposal format, validation
handling, and write protocol before proposing anything. The shell timeout
policy is read at plugin `setup`/agent registration, while compaction and
execution policy are re-read at each decision point.

## Hard Rules

- Inspect the project before recommending anything; base every choice on
  observed repository shape, files, and explicit user decisions.
- Never invent configuration keys, values, or defaults; use only what
  `references/schema.md` defines.
- Never write any file before `explicit confirmation`. After confirmation,
  write `.sowa/config.json` and only the agreed SOWA-related repository changes
  from the enablement spec; in the enablement path commit only those agreed
  paths path-scoped and never commit unrelated dirty files.
- Before writing in a git repository, check `git status` for every agreed
  target path: a tracked target with pre-existing modified or staged changes is
  a blocker that must be reported to the owner and not overwritten or
  committed; an untracked target file explicitly listed in the confirmed
  proposal may be updated and committed only after inspecting its content and
  preserving unrelated settings. A non-git project has no git preflight until
  after `git init`.
- Compose files remain standard. SOWA performs automatic compose derivation: it
  generates a deterministic sibling `.sowa-compose.generated.yml` in the slice
  worktree, keeps it locally git-excluded, and uses it for the slice lifecycle.
  The original compose is not modified, and the derived file and exclude
  machinery are never committed.
- Do not rewrite standard compose host ports into SOWA tokens. Assess compose
  files against the supported compose subset and legacy token acceptance in
  `references/schema.md`; unsupported constructs, derived-path conflicts, port
  drift, and derivation failures fail closed with actionable errors.
- Compose image policy runs on the effective compose at slice start and
  resume-restart. A configured `sandbox.pre_start` hook or a valid digest pin
  exempts services; `:latest`, untagged, and unclassifiable image expressions
  fail closed with `SANDBOX_IMAGE_POLICY_VIOLATION` unless the owner explicitly
  opts in with `sandbox.allow_mutable_images: true` (downgrades them to
  warnings); other mutable tags warn. A bare compose `build:` key is not an
  executed build step. A non-zero `sandbox.pre_start` hook throws
  `SANDBOX_PRE_START_FAILED` before compose mutation; `config validate` does
  not check compose image policy or run hooks.
- Never stage or commit `.env` or any other secret-bearing file (including
  files listed in `worktree.copy`); edits to the compose-directory `.env`
  remain uncommitted follow-ups. Edit that `.env` only to remove
  `SOWA_HOST_PORT_*` keys (always rejected) or `COMPOSE_PROJECT_NAME` when the
  original compose actually interpolates it; never require removing
  `LOOPBACK_IP` or an unused `COMPOSE_PROJECT_NAME`; never print secret values.
- Validate `.sowa/config.json` before committing; never commit a config that
  fails schema validation (`CONFIG_MISSING_ENV` is schema-valid and does not
  block a commit).
- Preserve unrelated file content and existing valid configuration settings.
- Never store secrets in `.sowa/config.json`; use `${VAR}` templates and
  report required environment variable names instead of values; never print
  secret values. Never write secrets into `sandbox.pre_start` or print them
  from hook commands; hook output is included in failure details without
  redaction.
- Do not run installers, elevated `portproxy` commands, or slice lifecycle
  commands; report them as external prerequisites. Do not amend or rewrite
  existing commits.
- Write JSON with two-space indentation and a trailing newline.
- Report to the user in the user's language.

## Workflow

1. Assess the project read-only using `references/assessment.md`. Locate the
   project root (the nearest git root, the nearest `.sowa/config.json`
   ancestor, or the current directory). Read an existing `.sowa/config.json` if
   present and run `{{SOWA_CLI}} config validate` on it to capture its current
   validation state. Inspect the repository shape, `.gitignore`, compose file
   candidates (supported compose subset, legacy token acceptance, derived-path
   conflicts, and the compose-directory `.env` policy), compose seeds, tracked
   and target-path git status, secret-bearing files, environment variable
   names, sandbox readiness, workflow artifacts, long-running command families,
   and temporary background services.
2. Build the target configuration from the full-enablement target in
   `references/assessment.md` and classify every gap as a repository-change
   gap, an external/machine prerequisite, or an objective platform limitation.
   No capability is disabled merely because a prerequisite is missing.
3. **Ready path (no repository-change gaps):** Propose the exact target
   configuration with rationale, prerequisites, risks, and follow-up manual
   steps; ask for `explicit confirmation`. After confirmation, preflight
   `.sowa/config.json` for pre-existing git changes, write it, validate it with
   `{{SOWA_CLI}} config validate`, and commit that path path-scoped only after
   validation.
4. **Enablement path (repository-change gaps exist):** Propose a one-time
   enablement spec inline with exact file-by-file repository changes, the
   target configuration, gap classification, a path-scoped commit plan with
   commit message, external prerequisites, and acceptance checks; ask for
   `explicit confirmation`. After confirmation, preflight the agreed target
   paths for pre-existing git changes when the project is a git repository,
   persist the spec at
   `docs/superpowers/specs/YYYY-MM-DD-sowa-enablement-design.md`, apply the
   agreed SOWA-related repository changes, write `.sowa/config.json`, validate the config, and only then commit the agreed paths path-scoped. For
   a non-git project, `git init` and the baseline initial commit happen after
   validation. Report remaining external prerequisites.
5. Report external machine prerequisites with exact commands (for example
   `{{SOWA_CLI}} portproxy install`) without running them; keep the sandbox
   enabled in the configuration. Report WSL Podman setup, the portproxy helper
   command, and the exported `${VAR}` environment variable names as
   prerequisites, not reasons to disable the sandbox.
6. Run `{{SOWA_CLI}} config validate` from the project before any commit and
   report the written path, validation result, and remaining follow-up manual
   steps. `config validate` checks only the configuration file, not slice-start
   preconditions such as tracked files, `.gitignore`, a clean tree, compose file
   existence and the supported compose subset, compose image policy or
   `sandbox.pre_start` hook execution, derived-path conflicts, the
   compose-directory `.env` policy, or the portproxy helper; report those
   separately from the assessment.
   - If validation fails with `references missing environment variable <NAME>`
     (code `CONFIG_MISSING_ENV`), the file is schema-valid: do not rewrite or
     weaken the sandbox section. Keep the schema-valid file, commit is allowed
     with the sandbox enabled, and report the missing environment variable as
     an external prerequisite. Disabling the sandbox requires a separate
     explicit owner decision and a re-confirmed configuration change.
   - For any other validation failure after writing, report the exact error,
     do not claim success, and do not commit. Fix mechanical mistakes and
     re-validate, or re-propose semantic changes for confirmation.
   - If an existing `.sowa/config.json` is invalid, diagnose the exact
     validation error first and propose the corrected full file before writing.
7. If the user declines or requests changes, do not write. Revise the proposal
   after further user input and ask for `explicit confirmation` again.

## Follow-Up Reporting

Report only remaining external prerequisites and unresolved blockers:

- WSL Podman availability or installation for the Windows sandbox.
- The Windows portproxy helper: report `{{SOWA_CLI}} portproxy install` as not
  run and leave installation as an elevated external prerequisite.
- Exported `${VAR}` environment variable names required by `sandbox.env`.
- Unrelated dirty files in the main working tree that block slice start when
  worktree isolation is enabled.
- An untracked enablement spec file when a non-git owner declined the baseline
  commit (worktree and sandbox stay disabled with the recorded owner decision).
- Any unresolved blocker such as a dirty tracked target path, a failed commit,
  or validation errors that could not be resolved mechanically.

Config and compose commits already handled by the skill are not follow-up
steps.

## References

- `references/schema.md` — complete `.sowa/config.json` schema, defaults,
  cross-field rules, template tokens, external prerequisites, and examples.
- `references/assessment.md` — read-only assessment checklist,
  full-enablement target, gap classification, proposal format, validation
  handling, and write protocol.
