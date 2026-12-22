# Subagent Shell Timeout Policy Design

## Context and Intent

A subagent previously hung while waiting on a shell command and could not finish
its task. In OpenCode V2, the `shell` tool accepts an optional `timeout` in
milliseconds (default 120000). When a foreground timeout expires, the command is
moved to the background rather than killed; a background command with a timeout
is stopped when that timeout expires. Code Mode (`execute`) exposes the shell
tool without `timeout` or `background` parameters, so those commands run until
they exit.

The owner wants a SOWA rule that every shell command run by a subagent must
have an explicit timeout of at most one hour, so a subagent cannot wait
indefinitely on a command and always returns a result or a blocker. The rule
must be added to every SOWA subagent's prompt when SOWA embeds/registers the
agents, not duplicated in `agents/*.md`. The project must be able to configure
the policy through its committed `.sowa/config.json`, including optional
regular-expression rules that select timeouts for specific command patterns.
Global user configuration is out of scope.

This is a single isolated slice of SOWA; stage framing is not applicable. It
extends the shared `.sowa/config.json` schema and the plugin agent registration
path. The SOWA repository's own `.sowa/config.json` is not modified (the policy
defaults apply). Existing slice-isolation, compaction, skill, and workflow
behavior for valid configurations must remain unchanged; invalid configuration
follows the documented plugin fallback and slice fail-closed behavior.

## Goals

- Append a mandatory shell-timeout rule to the prompt of every subagent loaded
  and registered by SOWA, at agent build/registration time, without editing
  `agents/*.md`.
- Require every shell command to be invoked directly through the shell tool
  (not through Code Mode `execute`) with an explicit integer `timeout` in
  milliseconds equal to the first matching regex rule's `timeout_ms` or, when
  no rule matches, `default_timeout_ms`. Omitting `timeout`, passing `0`, using
  an arbitrary value, or exceeding `max_timeout_ms` is forbidden.
- Allow `background: true` only for long-running service/server commands and
  only with an explicit `timeout` selected by the same rule logic; the host
  stops a background command when its timeout expires.
- Require subagents not to wait for or poll a background command; a foreground
  command that reaches its timeout and moves to the background is a blocker,
  and a background service that fails, times out, or stops while the task
  depends on it is a blocker.
- Add an optional `subagents.shell_timeout` section to `.sowa/config.json` with
  a project-tunable `max_timeout_ms` (which may only tighten the fixed one-hour
  ceiling), `default_timeout_ms`, and an ordered list of `{ pattern, flags?,
  timeout_ms }` regex rules (first match wins, validated at config load).
- Keep missing configuration operating with the default one-hour policy, and
  keep invalid configuration non-breaking for plugin setup: log a `[sowa]`
  warning and apply safe defaults. For an invalid config section (including
  `subagents`), plugin compaction falls back to `manual` compaction and
  `execution.auto_start: false`, and the shell-timeout policy falls back to the
  default rule; agents still register and slice CLI/`config validate` remain
  fail-closed on the shared strict schema. This behavior is explicitly
  documented and tested.
- Update the shipped `sowa-config` skill references and `README.md` to match
  the extended schema and behavior, with contract checks and automated tests.
- Preserve existing config consumers and output shapes: slice
  `loadConfig`/`validateConfigObject` keep returning only `{ filePresent,
  worktree, sandbox }`, while the shared loader validates and returns the new
  section for plugin consumers.

## Non-Goals

- Global user-level configuration (`~/.config/opencode/AGENTS.md`) or any rule
  outside SOWA agents.
- Runtime interception or rewriting of shell tool arguments; enforcement is
  prompt-level guidance to the subagent, not a host-side hard clamp.
- Editing `agents/*.md`, `rules/workflow.md` contract tokens, or per-agent
  static prompt files.
- Configuring timeouts per agent, per tool, or by command arguments beyond
  matching the full shell command string.
- Allowing a project to raise the ceiling above 3600000 ms or disable the
  mandatory timeout rule.
- New CLI commands, plugin tools, session hooks, or event subscriptions.
- Live OpenCode V2 host tests; host behavior remains mocked in unit tests and
  verified manually.

## Constraints and Verified Facts

- SOWA is pure ESM JavaScript with zero runtime dependencies, Node.js `>=20`,
  `node:test`, and permanent checks `npm run check` and `npm test`.
- OpenCode V2 `shell` input has an optional non-negative integer `timeout` in
  milliseconds with default `120000`. On a foreground timeout the command moves
  to the background; a background command is stopped when its timeout expires.
  Background calls have no timeout unless one is supplied. Code Mode shell
  input omits both `timeout` and `background` and commands run until they exit.
- `index.js` `setup(ctx, options)` loads agents via
  `loadAgents(agentsDir, { sowaRoot })` and registers them through
  `registerAgents(ctx, agents, { logger })`. Skill loading and registration are
  separate and unaffected.
- V2 plugin context exposes `ctx.location.directory` (the plugin instance
  location). `scripts/root.mjs` provides `resolveRepositoryRoot(startDir)`
  which resolves the nearest `.git` ancestor, then the nearest ancestor with
  `.sowa/config.json`, then the start directory. `session/event` directories
  use the same shared resolver family.
- `scripts/config.mjs` is the single strict `.sowa/config.json` schema and
  loader. It currently allows top-level `worktree`, `sandbox`, `compaction`,
  and `execution`, rejects unknown keys at every level, returns defaults when
  the file is missing, and normalizes values to camelCase. `loadSowaConfig`
  returns `{ filePresent, ...sections }`.
- The plugin compaction policy logs a `[sowa]` warning and falls back to manual
  defaults (`manual`, `auto_start: false`) on invalid config without breaking
  setup; the slice CLI and slice tools fail closed on invalid config. Because
  the shared validator validates the whole file, an invalid section invalidates
  the whole file for every shared-config reader. This slice keeps that single
  strict contract and documents the resulting fallback behavior.
- `.sowa/config.json` in the SOWA repository is committed and currently enables
  `compaction.mode: "auto"` and `execution.auto_start: true` with worktree and
  sandbox disabled. It is left unchanged; the default `subagents` policy
  applies.
- The `sowa-config` skill and its references are part of the configuration
  contract: `skills/sowa-config/SKILL.md`, `references/schema.md`, and
  `references/assessment.md` describe the config sections and are checked by
  `scripts/check-contracts.mjs` required-token rules and tests. `schema.md`
  currently states configuration is re-read at each decision point, which must
  be narrowed for the setup-time shell-timeout policy.
- Existing tests assert exact normalized slice config shapes and exact agent
  prompt contents, and may construct minimal plugin contexts without
  `ctx.location`; default policy injection must remain deterministic and tests
  must not read ambient project configuration from the process working
  directory.

## Approaches Considered

- **Where to inject the rule:** append it to every loaded agent prompt in code
  when SOWA builds/registers agents (chosen), versus duplicating the rule in
  each `agents/*.md` file (rejected: static, requires file edits and cannot
  carry project config), versus a global user instruction (rejected by the
  owner).
- **Config source:** extend the committed `.sowa/config.json` through the
  existing shared strict schema in `scripts/config.mjs` (chosen), versus a new
  separate project file (rejected: second configuration source) or plugin
  options only (rejected: deployment-specific and not committed project
  configuration).
- **Regex rule representation:** an ordered array of `{ pattern, flags?,
  timeout_ms }` with first-match-wins semantics (chosen), versus an object map
  from pattern to timeout (rejected: order would depend on object key order and
  is less explicit), versus a single pattern/timeout pair (rejected: too
  limited for typical projects).
- **Timeout selection:** use the first matching rule's `timeout_ms`, otherwise
  `default_timeout_ms`; arbitrary values in the range are not allowed (chosen),
  versus letting the model pick any value inside the range with the default as
  a hint (rejected: non-deterministic and harder to test).
- **Timeout ceiling configurability:** fixed global ceiling of 3600000 ms with
  optional `max_timeout_ms` that may only lower it (chosen), versus a freely
  configurable ceiling (rejected: violates the one-hour invariant).
- **Background commands:** allow `background: true` only for long-running
  services with an explicit timeout selected by the same rule logic (chosen),
  versus forbidding background entirely (rejected: subagents legitimately need
  to start temporary services) or allowing background without a timeout
  (rejected: unbounded lifetime and reintroduces indefinite waits).
- **Invalid project config:** keep the single strict whole-file schema; plugin
  consumers fall back to safe defaults with a warning while slice CLI/config
  validate fail closed (chosen), versus isolating `subagents` validation with a
  second tolerant reader so an invalid shell-timeout setting does not disable
  compaction/auto-start (rejected: divergent readers and inconsistent schema
  behavior).
- **Which agents receive the rule:** every SOWA subagent loaded from
  `agents/*.md` (chosen), versus only agents whose permissions currently allow
  shell (rejected: future permission changes could bypass the rule, and the
  owner asked for every subagent).

## Behavior

### Configuration schema

Add optional top-level `subagents` to `.sowa/config.json`. Allowed keys:

```json
{
  "subagents": {
    "shell_timeout": {
      "max_timeout_ms": 3600000,
      "default_timeout_ms": 3600000,
      "rules": [
        { "pattern": "^npm test(?:\\s|$)", "timeout_ms": 900000 },
        { "pattern": "playwright", "flags": "i", "timeout_ms": 1800000 }
      ]
    }
  }
}
```

Validation and normalization:

- `subagents` must be a JSON object; only `shell_timeout` is allowed. Missing
  `subagents` or `shell_timeout` yields defaults.
- `max_timeout_ms`: integer `1..3600000`, default `3600000`. Values above
  3600000 are invalid; a project may only tighten the ceiling.
- `default_timeout_ms`: integer `1..max_timeout_ms`, default
  `max_timeout_ms`.
- `rules`: array, default `[]`. Each entry must be an object with only `pattern`
  (required), `flags` (optional), and `timeout_ms` (required).
  - `pattern` is a non-empty string containing no control characters, NUL, CR,
    LF, or Unicode line separators (`U+2028`, `U+2029`). It must compile with
    `new RegExp(pattern, flags)`; invalid regular expressions fail validation
    with a field-specific error.
  - `flags` is an optional string containing only `i`, `m`, and `s` (no `g` or
    `y`); default `""`.
  - `timeout_ms`: integer `1..max_timeout_ms`.
  - Order is preserved; the first matching rule wins for a command.
- Normalized camelCase shape:
  `config.subagents.shellTimeout = { maxTimeoutMs, defaultTimeoutMs, rules:
  [{ pattern, flags, timeoutMs }] }`. `scripts/config.mjs` exports a frozen
  `DEFAULT_SUBAGENTS` constant with the default nested shape for tests and
  consumers.
- Validation errors use `SowaConfigError` with existing codes
  (`CONFIG_UNKNOWN_KEY` for unknown keys, `CONFIG_INVALID` for bad types,
  ranges, flags, control characters, or regex compilation) and field paths
  under `subagents.shell_timeout`.
- The section is independent of `worktree`, `sandbox`, `compaction`, and
  `execution`; it works in git and non-git projects and with or without other
  sections. The slice wrapper keeps returning only `{ filePresent, worktree,
  sandbox }`.

### Policy loading and failure behavior

- A new isolated module `scripts/subagents/shell-timeout.mjs` owns shell-timeout
  policy loading, prompt-rule rendering, and prompt application. It imports the
  shared config loader and root resolver instead of reading `.sowa/config.json`
  directly.
- Exported API:
  - `SHELL_TIMEOUT_RULE_MARKER = '<!-- sowa:subagent-shell-timeout -->'`.
  - `MAX_SHELL_TIMEOUT_MS = 3600000`.
  - `DEFAULT_SHELL_TIMEOUT_POLICY`: frozen policy object
    `{ maxTimeoutMs: 3600000, defaultTimeoutMs: 3600000, rules: [] }`.
  - `loadShellTimeoutPolicy(projectRoot, { logger = console } = {})`: returns
    a normalized policy. When `projectRoot` is `null`, `undefined`, or an empty
    string, returns the default policy without a warning. Otherwise resolves
    the repository root with `resolveRepositoryRoot`, loads configuration with
    the shared loader, and returns `config.subagents.shellTimeout`. A missing
    `.sowa/config.json` returns defaults without a warning. Any root resolution,
    read, parse, schema, or regex failure logs a `[sowa]` warning and returns
    the default policy.
  - `buildShellTimeoutRule(policy)`: renders the prompt rule block described
    below from a normalized policy, starting with the marker.
  - `applyShellTimeoutRule(agent, policy)`: returns a new agent object (without
    mutating the input) whose prompt has the rule appended; idempotent when the
    marker is already present.
- Policy resolution for plugin setup picks a single candidate directory: use
  `options.projectRoot` when it is a non-empty string, otherwise use
  `ctx.location.directory` when it is a non-empty string, otherwise use `null`.
  The first available candidate is authoritative: if root resolution or config
  loading fails for it, fall back to the default policy with a warning and do
  not try another candidate. No candidate returns the default policy without a
  warning; the process working directory is never used as a fallback.
- `loadAgents(agentsDir, options)` accepts optional
  `options.shellTimeoutPolicy` in the normalized policy shape
  `{ maxTimeoutMs, defaultTimeoutMs, rules }`, uses
  `DEFAULT_SHELL_TIMEOUT_POLICY` when omitted, and converts every loaded agent
  through `applyShellTimeoutRule`. It performs no config filesystem reads.
- `setup(ctx, options)` resolves the project policy as above and passes it to
  `loadAgents`; agent registration, tool registration, skills, compaction, and
  hooks remain independent and continue when policy resolution falls back.
- Configuration is read when agents are built during `setup`; edits take effect
  on the next plugin setup/agent registration, not dynamically mid-session.
  Compaction and execution policy keep their existing per-decision re-read
  behavior; `skills/sowa-config/references/schema.md` must distinguish the two.
- The slice CLI and `config validate` continue to validate the whole shared
  schema strictly and fail closed on invalid `subagents` configuration. For
  plugin consumers, any invalid config section invalidates the shared config
  load: compaction policy falls back to `manual` and `execution.auto_start:
  false` (existing behavior), and the shell-timeout policy falls back to the
  default rule; both log `[sowa]` warnings and setup continues.

### Prompt rule injection

- `setup` passes the resolved policy into `loadAgents(agentsDir, { sowaRoot,
  shellTimeoutPolicy })`; `loadAgents` applies the rule to every parsed agent
  prompt before returning it.
- The rule is appended to the end of each agent prompt as a clearly delimited
  runtime section with the stable marker. Application is idempotent: if the
  marker is already present, the prompt is not duplicated. Raw `agents/*.md`
  files and `parseAgentMarkdown` behavior are unchanged.
- Rule rendering is deterministic and contains:
  - the configured maximum and default timeout values in milliseconds;
  - an instruction that every shell command must call the `shell` tool directly
    with an explicit integer `timeout` in milliseconds equal to the first
    matching project regex rule's `timeout_ms`, or `default_timeout_ms` when no
    rule matches; omitting `timeout`, passing `0`, using any other value, or
    exceeding `max_timeout_ms` is forbidden;
  - the prohibition on invoking shell through Code Mode (`execute`), because it
    has no `timeout` parameter;
  - permission to use `background: true` only for long-running service/server
    commands, and only with an explicit timeout selected by the same rule logic;
    the host stops a background command when that timeout expires;
  - an instruction not to wait for or poll a background command and to continue
    only with work that does not depend on its completion;
  - ordered project regex rules: for each rule, the command pattern, flags, and
    timeout in milliseconds, stating that the first matching rule wins;
  - an instruction that if a foreground command reaches its timeout and moves
    to the background, or a background service fails, times out, or stops while
    the task depends on it, the subagent must report a blocker using its
    existing agent report contract (the report section defined by its prompt,
    or the final response when no blocker section exists) without inventing a
    new report heading.
- Patterns are rendered safely for prompt display using JSON string quoting;
  validation rejects CR/LF, NUL, control characters, and `U+2028`/`U+2029`, so
  rendered patterns cannot inject line breaks.

### Documentation and contracts

- `README.md` documents the runtime-injected rule, the fact that `agents/*.md`
  stay clean, the `subagents.shell_timeout` configuration example and defaults,
  regex rule semantics, background-service rules, invalid-config warning and
  fallback behavior (including compaction fallback for any invalid config
  section), setup-time read timing, and that the rule is prompt-level guidance
  rather than host-enforced interception.
- `skills/sowa-config/SKILL.md` covers the new configuration area alongside the
  existing four sections (five sections total) and updates the description of
  configuration reload timing where applicable.
- `skills/sowa-config/references/schema.md` lists `subagents` as an allowed
  top-level key, documents all fields/defaults/constraints, regex validation,
  background rules, failure behavior, setup-time reload timing for this section
  versus per-decision re-read for compaction/execution, and updates the full
  example.
- `skills/sowa-config/references/assessment.md` includes assessment and
  recommendation guidance for subagent shell timeouts (default one-hour policy,
  per-project ceiling tightening, and regex rules for known long-running
  command families, including temporary background services).
- `scripts/check-contracts.mjs` gains required-token checks for the updated
  skill references (and corresponding tests that removing a token is reported).
  No new required tokens are added to `agents/*.md` or `rules/workflow.md`
  unless documentation elsewhere requires them.
- Tests cover shared config validation/defaults/errors (including invalid regex,
  flags, ranges, cross-field `default_timeout_ms <= max_timeout_ms`, control /
  Unicode line-separator rejection), slice config shape and fail-closed
  behavior, policy loading and fallback (missing config, invalid config, root
  failure, candidate precedence, absent candidate), prompt rendering and
  idempotent application to all six agents, `setup` integration with project
  config and invalid config warnings including compaction fallback, updated
  exact-prompt test in `tests/slice/plugin-slice.test.mjs`, skill/reference
  contract tokens, and README documentation.

## Failure Handling Summary

| Situation | Behavior |
|---|---|
| No `.sowa/config.json` or no `subagents` section | Default policy: max 3600000 ms, default 3600000 ms, no regex rules; rule still injected into every agent. |
| `default_timeout_ms` omitted | Defaults to resolved `max_timeout_ms`. |
| `max_timeout_ms` above 3600000, non-integer, out of range, or cross-field violation | Config validation error; plugin compaction falls back to `manual` + `auto_start: false` with warning; shell-timeout policy falls back to defaults with warning; slice CLI/config validate fails closed. |
| Invalid regex, disallowed flags, empty/control/line-break pattern, or rule timeout out of range | Config validation error; same plugin fallback and slice fail-closed behavior as above. |
| Invalid configuration in any other section | Existing plugin compaction/execution fallback behavior unchanged; shell-timeout policy also falls back to defaults with warning; agents still register; slice CLI/config validate fails closed. |
| `options.projectRoot` unavailable and `ctx.location.directory` unavailable | Default policy applied without warning; process working directory is never read. |
| Selected candidate root resolution or config read fails | `[sowa]` warning and default policy; no fallback to a second candidate; agents still register with the mandatory rule. |
| Prompt already contains the rule marker | Rule is not appended a second time. |
| Intentional background service (`background: true`) with explicit timeout selected by rule logic | Allowed; command returns immediately and the host stops it at its timeout; subagent must not wait or poll and continues only independent work. |
| Foreground command reaches its timeout and moves to background | Subagent must not wait or poll; it reports a blocker in its existing report contract. |
| Background service fails, times out, or stops while the task depends on it | Subagent reports a blocker in its existing report contract. |

## Manual and Live-Host Caveats

- Unit tests mock agent registration and the OpenCode V2 plugin context; live
  host agent prompt rendering and registration with `ctx.location.directory`
  are verified manually.
- This rule guides the subagent model; the host shell tool does not enforce the
  prompt text. Live behavior when a subagent actually obeys or violates the
  timeout rule is manual/`Not verified` in automated tests.
