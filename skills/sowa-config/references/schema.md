# SOWA Configuration Schema

This reference defines the complete `.sowa/config.json` contract and the
external prerequisites for enabling SOWA isolation and sandbox features. The
validation command itself is defined in `SKILL.md`.

## File and Strictness

- Location: `<project-root>/.sowa/config.json`, committed to git at the
  repository root. Use one config per repository, including monorepos.
- The file is UTF-8 JSON; an optional UTF-8 BOM is stripped when loading.
- The root value must be a JSON object. Allowed top-level keys are `worktree`,
  `sandbox`, `compaction`, and `execution`. Every section is optional and must
  be a JSON object when present.
- Unknown keys are rejected at every level. Wrong types, malformed template
  tokens, unsupported enum values, and cross-field violations are rejected.
- Omitted fields take their defaults. Never write secrets: use `${VAR}`
  templates in `sandbox.env` values and let the environment supply values.

## Schema Reference

### `worktree`

| Key | Type | Default | Constraints |
| :--- | :--- | :--- | :--- |
| `enabled` | boolean | `false` | Controls worktree isolation. |
| `copy` | array of strings | `[]` | Each item must be a non-empty path string (no NUL). Lists paths copied into each slice worktree. |

### `sandbox`

| Key | Type | Default | Constraints |
| :--- | :--- | :--- | :--- |
| `enabled` | boolean | `false` | Requires `worktree.enabled: true`. |
| `runtime` | string | `"wsl-podman"` | Only `"wsl-podman"` is accepted. |
| `wsl_distro` | string or null | `null` | Non-empty string or `null`. |
| `compose_file` | string | `"docker-compose.yml"` | Non-empty string; repository-relative path to the compose file. |
| `health_service` | string or null | `null` | Non-empty string or `null`. |
| `health_timeout` | number | `60` | Positive finite number of seconds. |
| `env` | object | `{}` | Mapping of valid variable names to string templates. |
| `teardown` | object | `{}` | Contains `on_verified_closed` and `on_failed`. |
| `teardown.on_verified_closed` | string | `"volumes"` | One of `"volumes"`, `"containers"`, `"none"`. |
| `teardown.on_failed` | string | `"containers"` | One of `"volumes"`, `"containers"`, `"none"`. |

`sandbox.env` rules:

- Keys must match `^[A-Za-z_][A-Za-z0-9_]*$`.
- Keys `LOOPBACK_IP` and `COMPOSE_PROJECT_NAME` are reserved case-insensitively
  and cannot be declared.
- Values must be strings using only these template tokens:
  - `${VAR}` where `VAR` matches `^[A-Za-z_][A-Za-z0-9_]*$`;
  - `{ip}` for the slice loopback IP address;
  - `{project}` for the slice compose project name.
- Malformed, unterminated, or unknown tokens are rejected during schema
  validation.

### `compaction`

| Key | Type | Default | Constraints |
| :--- | :--- | :--- | :--- |
| `mode` | string | `"manual"` | One of `"manual"`, `"auto"`, `"off"`. |
| `method` | string | `"host"` | Only `"host"` is accepted. |

Behavior of `compaction.mode`:

- For a 1-2 task plan, plan-gate compaction is skipped: the tool counts
  `^### Task \d+:` headings in the validated plan file and sets
  `skipCompaction: true` only for 1 or 2 tasks. Counts of 0, 3 or more, or a
  read failure keep the normal compaction path.
- `"manual"` — asks the owner to compact context manually only for non-skipped
  plans; when compaction is skipped for a 1-2 task plan it instructs the model
  to stop the turn, report the saved plan, and wait for the owner's next
  message without asking to compact.
- `"auto"` — records the pending gate and requests host compaction through the
  host session API after the turn completes for non-skipped plans; for a 1-2
  task plan where compaction is skipped, the plugin re-reads policy after turn
  success and, with `execution.auto_start: true`, injects the execution prompt
  directly without requesting host compaction, otherwise it clears pending
  without compaction or prompt.
- `"off"` — instructs the model to continue without mentioning compaction; the
  stop gate still waits for the owner's next message.

### `execution`

| Key | Type | Default | Constraints |
| :--- | :--- | :--- | :--- |
| `auto_start` | boolean | `false` | Requires `compaction.mode: "auto"`. |

`execution.auto_start: true` applies only to the `plan_ready` gate, never to
`slice_pass`. On a correlated `plan_ready` compaction completion it injects one
prompt that starts a new turn to execute the saved plan; prompt injection after
skipped compaction for a 1-2 task plan happens directly after turn success
without waiting for compaction events. When `execution.auto_start: true`, the
owner plan-approval and route-override pause is removed after plan-gate
compaction or skipped compaction; leave it `false` to preserve that pause.

## Cross-Field Rules

- `sandbox.enabled: true` requires `worktree.enabled: true`.
- `execution.auto_start: true` requires `compaction.mode: "auto"`.
- `sandbox.runtime` accepts only `"wsl-podman"`.
- `compaction.method` accepts only `"host"`.

## Missing and Invalid Configuration Behavior

- Missing `.sowa/config.json`: effective defaults apply (`worktree.enabled:
  false`, `sandbox.enabled: false`, `compaction.mode: "manual"`,
  `compaction.method: "host"`, `execution.auto_start: false`). The config loader
  returns `filePresent: false`; the validation command reports the missing file
  as an error.
- Invalid configuration in the plugin compaction policy: the plugin logs a
  `[sowa]` warning and falls back to `manual` compaction and
  `execution.auto_start: false` without breaking setup.
- Invalid configuration in the slice CLI and slice tools: validation fails
  closed with the validator error message.
- Sandbox environment templates: when `sandbox.enabled` is true, slice preflight
  requires every `${VAR}` referenced by `sandbox.env` to exist in the
  environment. A missing variable fails with code `CONFIG_MISSING_ENV` and the
  message `sandbox.env.<key> references missing environment variable <NAME>`.
  When `sandbox.enabled` is false, this environment check is skipped.
- Configuration is re-read at each plugin decision point (tool calls,
  compaction scheduling, and post-compaction decisions), so edits take effect
  without reloading the plugin.

## Validation Scope

`config validate` validates only the configuration file: JSON parsing, schema
and cross-field rules, and sandbox `${VAR}` availability when sandbox is
enabled. It does not check slice-start preconditions such as git tracking,
`.gitignore`, a clean working tree, compose file existence or tokens, `.env`
reserved keys, or portproxy helper status. Report those separately from the
project assessment.

## External Prerequisites

### Worktree Isolation

- A git repository is required for worktree isolation. A non-git directory
  cannot enable worktree or sandbox; compaction and execution still work in
  place without git.
- `.worktrees/` must be committed in `.gitignore`.
- The main working tree must be clean at slice start except for the new
  untracked spec and plan.
- `.sowa/config.json` must be committed at HEAD in the main working tree before
  slice start; otherwise start fails with `CONFIG_NOT_TRACKED`.
- Slice worktrees live at `.worktrees/<slice-id>` on branch `feat/<slice-id>`.
- `worktree.copy` lists repository paths copied into the worktree; use it only
  for untracked local files needed inside worktrees.

### Sandbox and Compose File

- Sandbox requires Windows with WSL Podman.
- `sandbox.compose_file` resolves inside the repository root to an existing
  regular file and must be tracked at HEAD in the main working tree before
  slice start; otherwise start fails with `COMPOSE_NOT_TRACKED`.
- The compose file must be a single self-contained file:
  - `extends:` and `include:` keys are rejected with
    `COMPOSE_UNSUPPORTED_KEY`;
  - `LOOPBACK_IP` outside a comment is rejected with `COMPOSE_LOOPBACK_IP`;
  - UDP lines with SOWA host-port tokens are rejected with
    `COMPOSE_UDP_UNSUPPORTED`;
  - host ports must be published as exact TCP tokens
    `${SOWA_HOST_PORT_<port>:?<message>}` where `<port>` is a numeric logical
    port in `1..65535`; invalid tokens report `COMPOSE_INVALID_TOKEN` or
    `COMPOSE_PORT_RANGE`;
  - `$$` escaping and unbraced host-port forms are rejected.
  - Example: `127.0.0.1:${SOWA_HOST_PORT_5432:?postgres port}:5432`.
- A `.env` file next to the compose file must not declare `LOOPBACK_IP`,
  `COMPOSE_PROJECT_NAME`, or `SOWA_HOST_PORT_*`; violations report
  `COMPOSE_DOTENV_MANAGED_KEY`.
- Required `${VAR}` environment variables from `sandbox.env` must be available
  in the environment at slice preflight (`CONFIG_MISSING_ENV`).
- The Windows portproxy helper must be installed and version-matching before
  sandbox slices start (`PORTROXY_HELPER_MISSING` or
  `PORTROXY_HELPER_VERSION_MISMATCH`). Install it with an elevated one-time
  `portproxy install` invocation; status and uninstall are also available.
  Normal slice work stays unelevated. Helper status is not checked by
  `config validate`.

## Examples

Minimal valid file (all defaults):

```json
{}
```

Full valid file:

```json
{
  "worktree": {
    "enabled": true,
    "copy": [
      ".env.local"
    ]
  },
  "sandbox": {
    "enabled": true,
    "runtime": "wsl-podman",
    "wsl_distro": "Ubuntu-22.04",
    "compose_file": "docker-compose.yml",
    "health_service": "postgres",
    "health_timeout": 60,
    "env": {
      "DSN": "postgres://app:${DB_PASS}@{ip}:5432/{project}"
    },
    "teardown": {
      "on_verified_closed": "volumes",
      "on_failed": "containers"
    }
  },
  "compaction": {
    "mode": "auto",
    "method": "host"
  },
  "execution": {
    "auto_start": true
  }
}
```
