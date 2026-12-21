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
`references/assessment.md` for the read-only assessment checklist,
recommendation rules, proposal format, validation handling, and write protocol
before proposing anything. The shell timeout policy is read at plugin
`setup`/agent registration, while compaction and execution policy are re-read
at each decision point.

## Hard Rules

- Inspect the project before recommending anything; base every choice on
  observed repository shape, files, and explicit user decisions.
- Never invent configuration keys, values, or defaults; use only what
  `references/schema.md` defines.
- Never write any file before `explicit confirmation`. After confirmation,
  write only `.sowa/config.json`, creating `.sowa/` if it does not exist.
- Never store secrets in `.sowa/config.json`. Use `${VAR}` templates and report
  the required environment variable names instead of values.
- Do not run installers, slice lifecycle commands, or `portproxy` commands, and
  do not edit `.gitignore`, compose files, `.env` files, or any other project
  file. Report required external changes as follow-up manual steps.
- Write JSON with two-space indentation and a trailing newline.
- Report to the user in the user's language.

## Workflow

1. Assess the project read-only. Locate the project root (the nearest git root,
   the nearest `.sowa/config.json` ancestor, or the current directory). Read an
   existing `.sowa/config.json` if present and run
   `{{SOWA_CLI}} config validate` on it to capture its current validation
   state. Inspect the repository shape, `.gitignore`, compose file candidates
   and their slice-preflight rules (host-port token shape, unsupported keys,
   `.env` reserved keys), tracked status of the config and compose files,
   environment variable names, workflow artifacts, long-running command
   families, and temporary background services using
   `references/assessment.md`.
2. Ask the user only for decisions the project cannot answer, such as desired
   compaction behavior, whether to enable worktree isolation and sandbox,
   whether auto-start execution is wanted, and whether subagent shell timeout
   rules or a lower ceiling are needed for long-running commands and services.
3. Propose the configuration. Show the exact proposed `.sowa/config.json` JSON,
   explain every non-default choice with rationale, list prerequisites, risks,
   and follow-up manual steps, and ask the user for `explicit confirmation`.
4. On confirmation, create or update `.sowa/config.json`. Preserve unrelated
   valid settings from an existing config and apply the agreed changes. If an
   existing config is invalid, diagnose the exact validation error first and
   propose the corrected full file before writing it.
5. Run `{{SOWA_CLI}} config validate` from the project and report the written
   path, validation result, and remaining follow-up manual steps.
   `config validate` checks only the configuration file, not slice-start
   preconditions such as tracked files, compose tokens, `.gitignore`, a clean
   tree, or the portproxy helper; report those separately from the assessment.
   - If validation fails with `references missing environment variable <NAME>`
     (code `CONFIG_MISSING_ENV`), the file is schema-valid: do not rewrite or
     weaken the sandbox section. Keep the file, report the missing environment
     variable as an external prerequisite, and ask whether to keep the sandbox
     enabled or configure the environment variable.
   - For any other validation failure after writing, report the exact error and
     do not claim success. Fix mechanical mistakes, or re-propose semantic
     changes for confirmation.
6. If the user declines or wants changes, do not write. Revise the proposal
   after further user input and ask for `explicit confirmation` again.

## Follow-Up Reporting

When worktree isolation or sandbox is enabled, report the applicable manual
steps from `references/assessment.md` and `references/schema.md`:

- commit `.sowa/config.json` and the configured compose file at HEAD;
- keep `.worktrees/` committed in `.gitignore`;
- start slice work from a clean main working tree;
- export the required `${VAR}` environment variables;
- install the Windows portproxy helper with `{{SOWA_CLI}} portproxy install`
  when it is needed, reporting the command without running it.

## References

- `references/schema.md` — complete `.sowa/config.json` schema, defaults,
  cross-field rules, template tokens, external prerequisites, and examples.
- `references/assessment.md` — read-only assessment checklist, recommendation
  matrix, proposal format, validation handling, and write protocol.
