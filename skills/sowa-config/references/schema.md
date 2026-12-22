# SOWA Configuration Schema

This reference defines the complete `.sowa/config.json` contract and the
external prerequisites for enabling SOWA isolation and sandbox features. The
validation command itself is defined in `SKILL.md`.

## File and Strictness

- Location: `<project-root>/.sowa/config.json`, committed to git at the
  repository root. Use one config per repository, including monorepos.
- The file is UTF-8 JSON; an optional UTF-8 BOM is stripped when loading.
- The root value must be a JSON object. Allowed top-level keys are `worktree`,
  `sandbox`, `compaction`, `execution`, and `subagents`. Every section is
  optional and must be a JSON object when present.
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
| `pre_start` | string or null | `null` | Non-empty single-line string or `null`: no NUL, CR, LF, other C0 controls, DEL, `U+2028`, or `U+2029`. The original string including surrounding spaces is preserved. Optional WSL pre-start hook command run in the slice worktree before compose start or resume-restart. |
| `allow_mutable_images` | boolean | `false` | Strict boolean. Explicit owner opt-in that downgrades fail-closed image policy violations to warnings. |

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

The `LOOPBACK_IP` and `COMPOSE_PROJECT_NAME` reserved keys in `sandbox.env`
belong to `.sowa/config.json` and are distinct from the compose-directory
`.env` policy described under Sandbox and Compose File.

Behavior of `sandbox.pre_start`:

- The hook runs on `slice start` and on resume-restart (dead or missing stack)
  using the `sandbox` configuration recorded in the slice/sandbox state. A
  live-stack resume does not call `startSandbox`, so it runs no hook and emits
  no image policy warnings.
- The hook runs only after the effective compose image policy is accepted and
  before any compose mutation. After a successful hook, SOWA runs
  `podman compose down` without `-v` (named volumes are preserved) and then
  `podman compose up -d`; a `down` failure prevents `up -d` and keeps
  `SANDBOX_START_FAILED` behavior. Without `sandbox.pre_start`, only `up -d`
  runs with the existing argv.
- Hook command:
  `wsl [-d <distro>] --cd <worktreePath> -- env -u LOOPBACK_IP <managed env> sh -lc <command>`.
  The optional `-d <distro>` comes from `sandbox.wsl_distro`; managed env is
  `COMPOSE_PROJECT_NAME=<project>` plus sorted
  `SOWA_HOST_PORT_<logicalPort>=<port>` entries from the same managed compose
  environment used by compose commands. The hook command is passed as one argv
  element to `sh -lc`; there is no host shell interpolation, no host environment
  forwarding, no rendered `sandbox.env` injection, and no timeout. Direct
  low-level `startSandbox` calls validate the new fields with the same rules
  and throw `SANDBOX_INVALID_CONFIG` for invalid shapes.
- A non-zero exit, spawn throw, `result.error`, or invalid null/non-object spawn
  result throws `SANDBOX_PRE_START_FAILED` and spawns no compose `down`/`up`.
  Details include `sliceId`, `projectName`, `command`, `args`, and either
  `status`/`output` for a non-zero exit or `error` for a spawn failure. For a
  non-zero exit, `output` is trimmed `stderr` when `stderr` is non-empty,
  otherwise trimmed `stdout` (empty when both are empty), capped to the last
  2000 characters with a `...[truncated] ` prefix when truncated; the message
  includes the same bounded output when non-empty.
- Hook output is included in failure details and messages without secret
  redaction. Never put secrets in `sandbox.pre_start` and never print secrets
  from hook commands; hook and policy errors never include host environment
  values or rendered `sandbox.env` values.

#### Image policy

- The compose analyzer reports per-service metadata in file order:
  - `image` is `null` when the service has no `image:` key; otherwise
    `{ kind, value }`:
    - `literal`: a single plain, single-quoted, or double-quoted scalar that
      parses and contains no `$` character (including `$$`); `value` is the
      parsed string value with quotes removed;
    - `dynamic`: a scalar that parses and contains `$` interpolation or `$$`
      escaping; `value` is the parsed string value without resolving variables;
    - `unsupported`: an empty, block-scalar, flow-style, nested, malformed, or
      otherwise non-single-scalar `image:` value; `value` is the trimmed inline
      text from the `image:` line (`''` when the value is on following lines or
      absent).
  - `hasBuild` is `true` when a service-level `build:` key is present (scalar,
    nested mapping, or flow mapping). It is informational only: SOWA does not
    run `podman compose --build`, so a bare `build:` key is not an executed
    build step and never exempts the image policy.
- The policy runs inside `startSandbox` on the effective compose before any
  hook or compose spawn. The effective compose is
  `sandboxRecord.derivedComposeFile` when present, otherwise
  `sandboxRecord.composeFile`, otherwise `sandbox.compose_file`. Present but
  invalid or null record paths throw `SANDBOX_INVALID_RECORD`; an invalid config
  compose path throws `SANDBOX_INVALID_CONFIG`; compose path, file, read, and
  structural parse errors keep their existing `COMPOSE_*` codes. Unsupported
  `image:` metadata is a policy violation (`SANDBOX_IMAGE_POLICY_VIOLATION`),
  not `COMPOSE_UNSUPPORTED_SYNTAX`; structural compose errors keep existing
  codes.
- Classification and exemptions:
  - a configured `sandbox.pre_start` hook exempts all services (no warnings or
    violations);
  - a valid anchored digest pin
    `^[^@\s]+@(?:sha256:[0-9a-fA-F]{64}|sha512:[0-9a-fA-F]{128})$` passes as
    immutable; a valid digest wins over any tag, including
    `app:latest@sha256:<64 hex>`;
  - any other value containing `@` (malformed or truncated digest, extra suffix)
    is `unclassifiable`;
  - without `@`, the segment after the last `/` is inspected: no `:` is
    `untagged`; one `:` with an empty tag or more than one `:` is
    `unclassifiable`; tag `latest` is `latest`; any other tag is `mutable-tag`;
  - `dynamic` and `unsupported` metadata, empty literal values, and literals
    containing whitespace or control characters are `unclassifiable`;
  - services with no `image:` key are skipped.
- Policy matrix without `sandbox.pre_start`:
  - valid digest pin: allowed with no warning or violation;
  - `:latest`, untagged, and `unclassifiable` (malformed digest, empty tag,
    multiple colon, `dynamic`/`unsupported` metadata): fail closed with
    `SANDBOX_IMAGE_POLICY_VIOLATION` and no hook or compose spawn, unless
    `sandbox.allow_mutable_images: true` downgrades them to warnings;
  - other mutable tags (for example `postgres:16`): warnings only; the stack
    still starts, including when `sandbox.allow_mutable_images: true`.
  `sandbox.allow_mutable_images: true` is an explicit owner opt-in, never the
  default remediation.
- Policy entries are `{ service, image, kind, reason }`, where `image` is the
  metadata `image.value`, `kind` is `latest`, `untagged`, `mutable-tag`, or
  `unclassifiable`, and `reason` is exactly `latest tag`,
  `untagged image (implicit latest)`, `mutable tag`, or
  `unclassifiable image expression`. Entries preserve service file order and
  contain no environment values.
- A policy violation message includes the slice id, each violating service,
  image, and reason, and remediation (configure `sandbox.pre_start`, pin each
  image to a digest, or set `sandbox.allow_mutable_images: true`); details
  include `sliceId`, `projectName`, `composeFile`, and `violations`. Dynamic
  image expressions are reported as literal compose text without resolving
  them; errors and warnings never include host environment values, rendered
  `sandbox.env` values, or secrets.
- Accepted warnings are plain strings, one per entry, containing the slice id,
  service, image, reason, and remediation (`sandbox.pre_start` or a digest pin).
  `startSandbox` emits them after policy evaluation and before hook or compose
  commands through an optional `onWarning` callback, or through `console.warn`
  with a `Warning: ` prefix when omitted; callback exceptions propagate.
  Image-policy warnings are returned transiently on successful `slice start`
  and `slice resume`. The same transient lifecycle warning channel and
  rendering also carries other successful lifecycle warnings, such as deferred
  locked-worktree cleanup on close, reconcile, recover, discard, and teardown
  (including plugin deleted-result tool content). Failed operations do not
  return warnings, and persisted slice/sandbox records never contain warnings.
  The CLI prints each warning to stderr as `Warning: <text>\n`, and plugin tool
  content appends `Warning: <text>` lines; stdout and exit codes are unchanged.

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

### `subagents`

| Key | Type | Default | Constraints |
| :--- | :--- | :--- | :--- |
| `shell_timeout` | object | `{}` | Contains `max_timeout_ms`, `default_timeout_ms`, and `rules`; unknown keys are rejected. |
| `subagents.shell_timeout.max_timeout_ms` | integer | `3600000` | Integer `1..3600000`. The ceiling `3600000` ms (one hour) is fixed; a project may only lower it. |
| `subagents.shell_timeout.default_timeout_ms` | integer | resolved `max_timeout_ms` | Integer `1..max_timeout_ms`. |
| `subagents.shell_timeout.rules` | array | `[]` | Ordered list of rule objects; each rule allows only `pattern`, `flags`, and `timeout_ms`. |
| `rules[].pattern` | string | required | Non-empty single-line string with no NUL, CR, LF, other control characters, or `U+2028`/`U+2029`; must compile with `new RegExp(pattern, flags)`. |
| `rules[].flags` | string | `""` | Only unique characters from `i`, `m`, and `s`; `g`, `y`, and other flags are rejected. |
| `rules[].timeout_ms` | integer | required | Integer `1..max_timeout_ms`. |

Behavior of `subagents.shell_timeout`:

- Rules are evaluated in order against the full shell command string; the
  first matching rule wins and supplies `timeout_ms`. When no rule matches,
  `default_timeout_ms` applies.
- Every SOWA subagent prompt receives the rendered mandatory shell timeout rule
  at agent load/registration during plugin `setup`; `agents/*.md` stay
  unchanged and the rule is not appended twice.
- The rendered rule requires every shell command to use the `shell` tool
  directly with an explicit integer `timeout` in milliseconds equal to the
  first matching rule's `timeout_ms` or `default_timeout_ms`. Omitting
  `timeout`, passing `0`, using an arbitrary value, or exceeding
  `max_timeout_ms` is forbidden.
- Shell commands must never be invoked through Code Mode (`execute`), which has
  no `timeout` parameter.
- `background: true` is allowed only for long-running service or server
  commands and only with an explicit timeout selected by the same rule logic;
  the host stops a background command when its timeout expires. Subagents must
  not wait for or poll a background command and continue only with independent
  work.
- If a foreground command reaches its timeout and moves to the background, or a
  background service fails, times out, or stops while the task depends on it,
  the subagent reports a blocker through its existing agent report contract
  (the report section defined by its prompt, or the final response when no
  blocker section exists) without inventing a new report heading.
- The policy is read at plugin `setup`/agent registration, so edits take effect
  on the next plugin setup or agent registration. Compaction and execution
  policy keep their per-decision re-read behavior described below.

## Cross-Field Rules

- `sandbox.enabled: true` requires `worktree.enabled: true`.
- `execution.auto_start: true` requires `compaction.mode: "auto"`.
- `sandbox.runtime` accepts only `"wsl-podman"`.
- `compaction.method` accepts only `"host"`.
- `subagents.shell_timeout.max_timeout_ms` cannot exceed `3600000`;
  `default_timeout_ms` and every rule `timeout_ms` cannot exceed
  `max_timeout_ms`.

## Missing and Invalid Configuration Behavior

- Missing `.sowa/config.json`: effective defaults apply (`worktree.enabled:
  false`, `sandbox.enabled: false`, `sandbox.pre_start: null`,
  `sandbox.allow_mutable_images: false`, `compaction.mode: "manual"`,
  `compaction.method: "host"`, `execution.auto_start: false`,
  `subagents.shell_timeout.max_timeout_ms: 3600000`,
  `subagents.shell_timeout.default_timeout_ms: 3600000`,
  `subagents.shell_timeout.rules: []`). The config loader returns
  `filePresent: false`; the validation command reports the missing file as an
  error.
- Existing slice/sandbox records without the new sandbox fields are not
  rewritten and behave as `preStart: null` and `allowMutableImages: false`; new
  records persist the normalized `preStart` and `allowMutableImages` fields.
- Invalid configuration for plugin consumers: the shared strict schema
  validates the whole file, so an invalid section (including `subagents`)
  invalidates the shared config load. Plugin setup logs a `[sowa]` warning,
  compaction falls back to `manual` compaction with `execution.auto_start:
  false`, the shell-timeout policy falls back to the default
  `subagents.shell_timeout` policy (`max_timeout_ms: 3600000`,
  `default_timeout_ms: 3600000`, `rules: []`), and agents still register with
  the mandatory rule without breaking setup.
- Invalid configuration in the slice CLI and slice tools: validation fails
  closed with the validator error message.
- Sandbox environment templates: when `sandbox.enabled` is true, slice preflight
  requires every `${VAR}` referenced by `sandbox.env` to exist in the
  environment. A missing variable fails with code `CONFIG_MISSING_ENV` and the
  message `sandbox.env.<key> references missing environment variable <NAME>`.
  When `sandbox.enabled` is false, this environment check is skipped.
- Read timing: `subagents.shell_timeout` is read at plugin `setup`/agent
  registration, so edits take effect on the next plugin setup or agent
  registration. Compaction and execution configuration is re-read at each
  plugin decision point (tool calls, compaction scheduling, and
  post-compaction decisions), so edits to those sections take effect without
  reloading the plugin.

## Validation Scope

`config validate` validates only the configuration file: JSON parsing, schema
and cross-field rules, and sandbox `${VAR}` availability when sandbox is
enabled. It does not check compose image policy or execute `sandbox.pre_start`
hooks. It also does not check slice-start preconditions such as git tracking,
`.gitignore`, a clean working tree, compose file existence or the supported
compose subset, derived-path conflicts, compose-directory `.env` policy, or
portproxy helper status. Report those separately from the project assessment.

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
- Git tracking is checked before slice start. An untracked compose file reports
  `COMPOSE_NOT_TRACKED`; path and file errors use the mapping under
  Fail-closed errors.
- Compose files remain standard. SOWA performs automatic compose derivation:
  at slice start and across lifecycle operations it analyzes the original
  compose and writes a deterministic sibling `.sowa-compose.generated.yml` in
  the slice worktree. The original compose is never modified and remains usable
  with plain `docker compose up`.

#### Derived output

- Published TCP host ports in the original compose become exact
  `${SOWA_HOST_PORT_<logicalPort>:?<message>}` tokens in the derived file.
  Standard ports use `SOWA host port <logicalPort>` as the message; legacy
  tokens preserve their message.
- A literal `container_name` becomes `<projectName>-<value>`.
- `image:` and `build:` lines (including nested build mappings) are preserved
  byte-for-byte and derivation remains deterministic.
- The derived file is deterministic LF output with the
  `# Generated by SOWA; do not edit.` header.
- Port reallocation changes managed environment values only; derived content
  stays unchanged.

#### Local exclusion and lifecycle

- SOWA manages a local exclude entry in the shared
  `<git-common-dir>/info/exclude` under a repo-local lock so the worktree stays
  clean. The derived file and exclude machinery are never committed.
- The derived file and the managed exclude entry are preserved while the
  worktree exists. When the worktree is removed on rollback, close volumes,
  discard, or closed-pending teardown volumes, the derived file is removed with
  the worktree, and the exclude entry is removed only when no other
  slice/sandbox record references the same normalized derived path; shared
  exclude entries are preserved.
- When derivation is needed (`sandboxRecord.derivedComposeFile` is present or
  `requiresDerivation: true`), resume and lifecycle operations
  refresh/regenerate a missing or stale derived file and repair a lost exclude
  entry.
- Logical-port drift fails closed with `COMPOSE_PORTS_MISMATCH`. An invalid or
  missing original compose fails closed instead of using a stale derived file.
- Legacy tokenized compose without a sandbox derived record (including a
  literal `container_name`) keeps using the original compose path and creates
  no derived/exclude/record state.

#### Supported compose subset

Compose files in the supported compose subset are block-style compose with a
top-level `services:` mapping:

- short and long TCP port syntax;
- numeric host and container ports in `1..65535`;
- optional `127.0.0.1` or `0.0.0.0` host IP, normalized to `127.0.0.1`;
- optional `/tcp`;
- literal unique `container_name` matching `^[A-Za-z0-9][A-Za-z0-9_.-]*$`
  without interpolation; the derived `<projectName>-<value>` name must be
  `<= 255` characters.

Unsupported constructs fail closed:

- anchors, aliases, and merge keys;
- flow-style for services, ports, or `container_name`;
- tab indentation in structural lines (tabs inside block-scalar bodies are
  scalar content);
- multi-document markers;
- `extends:` and `include:`;
- `LOOPBACK_IP` outside comments (including block-scalar content);
- UDP, SCTP, or other non-TCP protocols;
- port ranges;
- ephemeral or container-only ports;
- dynamic port interpolation;
- unsupported host IPs or IPv6;
- malformed or out-of-position `SOWA_HOST_PORT` references;
- invalid, duplicate, or too-long `container_name`.

#### Legacy token acceptance

Exact legacy `${SOWA_HOST_PORT_<port>:?<message>}` tokens are accepted only in
published host-port position and normalized. The message cannot contain quotes,
backslashes, braces, dollar signs, or control characters. Malformed,
non-exact, or out-of-position forms fail closed with `COMPOSE_INVALID_TOKEN`,
including a legacy port `0`, leading zeros, or more than five digits. An exact
legacy token whose numeric value is outside `1..65535` reports
`COMPOSE_PORT_RANGE`. Standard numeric ports outside `1..65535` report
`COMPOSE_UNSUPPORTED_PORT`.

#### Fail-closed errors

- File/path:
  - `COMPOSE_PATH_INVALID`: the compose path is empty, absolute, contains NUL
    or an empty segment, escapes the project root, or resolves outside it.
  - `COMPOSE_FILE_MISSING`: the compose path is missing or not a regular file.
  - `COMPOSE_READ_FAILED`: accessing, resolving, or reading the compose file
    fails.
  - `COMPOSE_NOT_TRACKED`: the compose file is not tracked at HEAD before slice
    start.
- Unsupported compose:
  - `COMPOSE_UNSUPPORTED_KEY`: `extends:` or `include:` is present.
  - `COMPOSE_LOOPBACK_IP`: `LOOPBACK_IP` is referenced outside comments,
    including block-scalar content.
  - `COMPOSE_UNSUPPORTED_SYNTAX`: unsupported YAML or compose structure.
  - `COMPOSE_UNSUPPORTED_PORT`: unsupported port syntax, or a standard numeric
    port outside `1..65535`.
  - `COMPOSE_UDP_UNSUPPORTED`: UDP, SCTP, or another non-TCP protocol.
  - `COMPOSE_INVALID_CONTAINER_NAME`: invalid, duplicate, or too-long
    `container_name`.
- Legacy tokens:
  - `COMPOSE_INVALID_TOKEN`: malformed, non-exact, or out-of-position token
    forms, including legacy port `0`, leading zeros, or more than five digits.
  - `COMPOSE_PORT_RANGE`: an exact legacy token whose numeric value is outside
    `1..65535`.
- Compose-directory `.env`:
  - `COMPOSE_DOTENV_MANAGED_KEY`: a rejected key is declared in the
    compose-directory `.env`.
  - `COMPOSE_DOTENV_READ_FAILED`: the compose-directory `.env` file cannot be
    read.
- Derived lifecycle:
  - `COMPOSE_PORTS_MISMATCH`: logical ports in the current original compose
    differ from the recorded sandbox port allocation.
  - `COMPOSE_DERIVED_PATH_CONFLICT`: the derived path conflicts with the
    compose path, tracked files, `worktree.copy`, or a pre-existing user file.
  - `COMPOSE_DERIVED_REGENERATION_FAILED`: a missing or stale derived file
    cannot be regenerated during lifecycle cleanup or resume.
  - `COMPOSE_DERIVED_WRITE_FAILED`: writing the derived file fails.
  - `COMPOSE_DERIVED_NOT_IGNORED`: the derived file is still dirty after local
    exclusion.
  - `GIT_LOCAL_EXCLUDE_FAILED`: resolving or updating the shared
    `<git-common-dir>/info/exclude` entry fails.
- Sandbox pre-start hook and image policy:
  - `SANDBOX_PRE_START_FAILED`: the configured `sandbox.pre_start` hook could
    not run, returned an invalid spawn result, or exited non-zero; no compose
    `down`/`up` runs.
  - `SANDBOX_IMAGE_POLICY_VIOLATION`: the effective compose uses a fail-closed
    image expression (`:latest`, untagged, or unclassifiable) without
    `sandbox.pre_start` or `sandbox.allow_mutable_images: true`; no hook or
    compose command runs.

#### Compose-directory `.env` policy

The compose-directory `.env` file follows a separate policy from the
`sandbox.env` reserved keys in `.sowa/config.json`:

- `SOWA_HOST_PORT_*` is always rejected with `COMPOSE_DOTENV_MANAGED_KEY`.
- `COMPOSE_PROJECT_NAME` is rejected with `COMPOSE_DOTENV_MANAGED_KEY` only
  when the original compose interpolates it outside comments (including
  block-scalar content; `$$` escaping does not count); otherwise it is allowed.
- `LOOPBACK_IP` is always allowed in compose-directory `.env`, while the
  original compose still cannot reference it outside comments
  (`COMPOSE_LOOPBACK_IP`).
- A compose-directory `.env` read failure reports `COMPOSE_DOTENV_READ_FAILED`.

#### Environment and helper prerequisites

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
    "pre_start": "make build",
    "allow_mutable_images": false,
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
  },
  "subagents": {
    "shell_timeout": {
      "max_timeout_ms": 3600000,
      "default_timeout_ms": 3600000,
      "rules": [
        {
          "pattern": "^npm test(?:\\s|$)",
          "timeout_ms": 900000
        },
        {
          "pattern": "playwright",
          "flags": "i",
          "timeout_ms": 1800000
        }
      ]
    }
  }
}
```
