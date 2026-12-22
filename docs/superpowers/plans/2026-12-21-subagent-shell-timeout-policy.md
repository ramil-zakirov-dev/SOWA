# Subagent Shell Timeout Policy Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Inject a mandatory per-subagent shell timeout rule into every SOWA subagent prompt at agent load/registration time, configurable per project through `.sowa/config.json` with ordered regex timeout rules and a fixed one-hour ceiling.

**Architecture:** Extend the shared strict `.sowa/config.json` validator in `scripts/config.mjs` with a `subagents.shell_timeout` section. Add `scripts/subagents/shell-timeout.mjs` to load the policy (warning and falling back to the default one-hour policy on errors), render a deterministic prompt rule, and append it idempotently to agent prompts. `loadAgents` applies the rule; `setup` resolves the project root from `options.projectRoot` or `ctx.location.directory` and passes the resolved policy. Update `sowa-config` skill references, `README.md`, and contract tests to document and guard the new section.

**Tech Stack:** Node.js >=20 ESM, zero runtime dependencies, `node:test`, `node:fs`, `node:path`, OpenCode V2 plugin APIs (mocked in unit tests).

**Spec:** `docs/superpowers/specs/2026-12-21-subagent-shell-timeout-policy-design.md`

## Global Constraints

- SOWA stays pure ESM JavaScript with zero runtime dependencies; Node.js `>=20` (`package.json` `engines.node`).
- Do not edit `AGENTS.md`, `package.json`, `.sowa/config.json`, `rules/workflow.md`, `agents/*.md`, or files outside the exact list in each task.
- All new and modified files are UTF-8 without BOM, LF, final newline (`.gitattributes` `* text=auto eol=lf`).
- Spec and plan documents remain untracked under `docs/`; task commits include only the files listed in each task.
- Code comments and identifiers must not cite specs, plans, docs, ADRs, or checklists; state only the runtime reason.
- The shell timeout ceiling is fixed at `3600000` ms (one hour); `max_timeout_ms` may only lower it. `default_timeout_ms` defaults to `max_timeout_ms`.
- Timeout selection is deterministic: first matching regex rule's `timeout_ms`, otherwise `default_timeout_ms`; omitting `timeout`, `0`, arbitrary values, or values above `max_timeout_ms` are forbidden.
- Shell must be invoked directly (never through Code Mode `execute`, which has no timeout parameter); `background: true` is allowed only for long-running service/server commands with an explicit timeout selected by the same rule logic.
- The rule is prompt-level guidance injected at agent load/setup time; host shell args are not intercepted, and live host/timeout behavior is manual verification and expected `Not verified`.
- Invalid configuration remains non-breaking for plugin setup: `[sowa]` warning, compaction falls back to `manual` + `execution.auto_start: false`, shell-timeout policy falls back to the default one-hour rule, agents still register; slice CLI and `config validate` remain fail-closed on the shared strict schema.
- Keep all existing slice, compaction, skill, and contract behavior passing for valid configurations; only the intentional test assertion updates listed in tasks are allowed.
- Do not start execution while unrelated uncommitted changes exist in the working tree; the orchestrator commits task changes after `task-verifier PASS` (plan-executor does not commit).

## Review Focus

1. Invalid `subagents` configuration (bad regex, disallowed flags, out-of-range/non-integer timeouts, unknown keys, control or Unicode line-separator patterns): validation rejects with field-specific errors; plugin setup warns and still injects the default rule; plugin compaction falls back to `manual` + `auto_start: false`; slice CLI/config validate fail closed — covered in Task 1, Task 2, and Task 3 tests.
2. Project-root candidate precedence: `options.projectRoot` is authoritative over `ctx.location.directory`; a failed first candidate warns and returns defaults without trying the second; no candidate returns defaults without warning and never reads `process.cwd()` — covered in Task 2 and Task 3 tests.
3. Timeout and background semantics in the rendered rule: explicit timeout chosen from first matching rule/default, no omission/`0`/arbitrary values, no shell via Code Mode `execute`, `background: true` only for services with explicit timeout, no wait/poll, foreground timeout/move and service failure are blockers reported in the existing agent report contract — covered in Task 2 rule-render tests and Task 4 documentation contract tests.
4. Prompt application safety and idempotence: patterns are JSON-quoted and cannot inject line breaks; applying the rule twice does not duplicate the marker; input agents/raw `agents/*.md` are unchanged; all six agents receive the rule; the existing exact-prompt test is updated — covered in Task 1, Task 2, and Task 3 tests.
5. Config reload and docs contract: `subagents.shell_timeout` is read at setup/agent registration, while compaction/execution remain re-read at plugin decision points; README and `sowa-config` skill references describe defaults, fallback behavior, and prompt-level caveat; contract guard catches missing reference tokens — covered in Task 4 tests.

## Verification Plan

- **Pipeline audit:** `skipped (unchanged since 90e4594899c765dbc3915f7fdd8e0d4e8098bdfc)`. `AGENTS.md` `## Checks` has Task-level and Slice-level sections; `git diff 90e4594899c765dbc3915f7fdd8e0d4e8098bdfc..HEAD --stat -- AGENTS.md package.json .gitattributes` is empty and the checks section was not edited; no pipeline manifests/CI/lint/type/build configs were added.
- **Slice base:** `74338aaa9ed1767556146fc6e757852048cb617b` (clean HEAD at execution start; re-pinned from `002ddfd224a1e9db33499438969e5f3b5daf4f2a` after the unrelated skills-watcher changes in `index.js` and `tests/skills/plugin-skill.test.mjs` were committed as `74338aa`; parent of the Task 1 commit). Isolation is disabled (`worktree.enabled: false`, `sandbox.enabled: false`); work is committed directly on main by the orchestrator after each `task-verifier PASS`.
- **Task-level / Slice-level:** permanent commands from `AGENTS.md` `## Checks` — `npm run check`, `npm test`. Run both for each task and at slice verification; slice verification additionally runs `git diff --check <slice-base>..HEAD` and the full permanent pipeline.
- **Not applicable:** permanent opt-outs from `AGENTS.md`: install (`none — zero runtime dependencies`), single test (`none — use npm test`), lint/format (`none`), typecheck (`none`), build (`none`), integration/E2E (`none`), CI (`none`).
- **Slice exceptions:** none.
- **Expected Not verified:** live OpenCode V2 host agent prompt rendering/registration with `ctx.location.directory`, actual subagent `shell` tool timeout/background behavior, and model compliance with the injected prompt rule. Automated tests mock host boundaries and report these as `Not verified`, never `PASS`.

---

### Task 1: Shared config schema for `subagents.shell_timeout`

**Files:**
- Modify: `scripts/config.mjs`
- Create: `tests/subagents/config.test.mjs`
- Modify: `tests/compaction/config.test.mjs`
- Modify: `tests/compaction/policy.test.mjs`

**Interfaces:**
- Consumes: existing `SowaConfigError`, `deepFreeze`, `isPlainObject`, `assertPlainObject`, `assertKnownKeys`, `validateSowaConfigObject`, `loadSowaConfig`, `defaultConfig` in `scripts/config.mjs`; slice `loadConfig`/`validateConfigObject` in `scripts/slice/config.mjs`; `resolvePolicyForDirectory` in `scripts/compaction/policy.mjs`.
- Produces:
  - `MAX_SHELL_TIMEOUT_MS = 3600000` exported from `scripts/config.mjs`.
  - `DEFAULT_SUBAGENTS` frozen `{ shellTimeout: { maxTimeoutMs: 3600000, defaultTimeoutMs: 3600000, rules: [] } }` exported from `scripts/config.mjs`.
  - `validateSowaConfigObject(raw)` accepts optional top-level `subagents` with only `shell_timeout` containing only `max_timeout_ms`, `default_timeout_ms`, `rules`; returns normalized `subagents: { shellTimeout: { maxTimeoutMs, defaultTimeoutMs, rules: [{ pattern, flags, timeoutMs }] } }`.
  - `loadSowaConfig(root)` returns `{ filePresent, worktree, sandbox, compaction, execution, subagents }`; missing file returns default `subagents`.
  - Slice `loadConfig`/`validateConfigObject` keep exact keys `{ filePresent, worktree, sandbox }` / `{ worktree, sandbox }` and map invalid `subagents` errors to `SliceError` with the underlying code.

- [ ] **Step 1: Write failing tests**

Create `tests/subagents/config.test.mjs` using temporary directories (`fs.mkdtempSync`, `t.after` cleanup) and a `writeConfig(root, raw)` helper. Cover:

- `DEFAULT_SUBAGENTS` deep-equals `{ shellTimeout: { maxTimeoutMs: 3600000, defaultTimeoutMs: 3600000, rules: [] } }` and is frozen; `MAX_SHELL_TIMEOUT_MS === 3600000`; `validateSowaConfigObject({})` and `loadSowaConfig(emptyRoot)` include that default `subagents` shape.
- Valid normalization: config with `subagents.shell_timeout` max `1800000`, default `600000`, and ordered rules `{ pattern: '^npm test(?:\\s|$)', timeout_ms: 900000 }` and `{ pattern: 'playwright', flags: 'i', timeout_ms: 1200000 }` normalizes to camelCase `maxTimeoutMs`, `defaultTimeoutMs`, `rules: [{ pattern, flags: '', timeoutMs: 900000 }, { pattern: 'playwright', flags: 'i', timeoutMs: 1200000 }]` preserving order; omitting `default_timeout_ms` defaults it to `max_timeout_ms` (both when max is default and when max is `1800000`).
- Validation rejects with `SowaConfigError`: non-object `subagents`/`shell_timeout`/rule entries; unknown keys `subagents.extra`, `subagents.shell_timeout.extra`, rule `extra`; `max_timeout_ms` values `0`, `-1`, `1.5`, `'3600000'`, `3600001`; `default_timeout_ms` values `0`, `max + 1`, `1.5`, `'5'`; `rules` non-array; missing/empty/whitespace `pattern`; `pattern` containing `\n`, `\r`, `\0`, `\u001f`, `\u007f`, `\u2028`, or `\u2029`; invalid regex `'('`; flags `'g'`, `'y'`, `'x'`, or duplicate `'ii'`; rule `timeout_ms` values missing, `0`, `max + 1`, `1.5`, `'5'`. Assert unknown-key errors use `CONFIG_UNKNOWN_KEY` and other validation errors use `CONFIG_INVALID`, and messages include the relevant `subagents.shell_timeout...` field path.
- `loadSowaConfig` returns normalized `subagents` for a valid file and throws `SowaConfigError` for invalid `subagents` (for example invalid regex or out-of-range timeout).
- Slice wrappers: `loadConfig(root)` on a config with valid `subagents` returns only keys `['filePresent', 'sandbox', 'worktree']`; `validateConfigObject({ subagents: { shell_timeout: { rules: [{ pattern: '(', timeout_ms: 1000 }] } } })` throws `SliceError` with code `CONFIG_INVALID` and message matching `subagents.shell_timeout`.
- Integration with compaction fallback: `resolvePolicyForDirectory` on a config with valid `compaction: { mode: 'auto' }`, `execution: { auto_start: true }` and invalid `subagents.shell_timeout` (e.g. bad regex) returns `{ mode: 'manual', method: 'host', autoStart: false }`, `fallback: true`, and one `[sowa]` warning; with valid `subagents` it returns `{ mode: 'auto', method: 'host', autoStart: true }`, `fallback: false`, no warnings.

Also update existing central tests: in `tests/compaction/config.test.mjs`, assert `config.subagents` equals the default in the missing-config defaults test and import `DEFAULT_SUBAGENTS`; in `tests/compaction/policy.test.mjs`, add an invalid-`subagents` config string to the existing `resolvePolicyForDirectory falls back with warning on invalid config` cases list.

- [ ] **Step 2: Run `npm test`; verify the new tests fail** because `subagents` validation/defaults and the `DEFAULT_SUBAGENTS`/`MAX_SHELL_TIMEOUT_MS` exports are missing.

- [ ] **Step 3: Implement in `scripts/config.mjs`**

Add `MAX_SHELL_TIMEOUT_MS = 3600000`, `DEFAULT_SUBAGENTS`, and `defaultSubagents()` returning `{ shellTimeout: { maxTimeoutMs, defaultTimeoutMs, rules: [] } }`; add `subagents: defaultSubagents()` to `defaultConfig()`. In `validateSowaConfigObject`:

- allow `'subagents'` in the top-level `assertKnownKeys` list;
- parse `raw.subagents` (default `{}`) with `assertPlainObject(..., 'subagents')` and `assertKnownKeys(..., ['shell_timeout'], 'subagents')`;
- parse `raw.subagents.shell_timeout` (default `{}`) with `assertPlainObject(..., 'subagents.shell_timeout')` and `assertKnownKeys(..., ['max_timeout_ms', 'default_timeout_ms', 'rules'], 'subagents.shell_timeout')`;
- validate `max_timeout_ms` as integer `1..MAX_SHELL_TIMEOUT_MS` default `MAX_SHELL_TIMEOUT_MS`; validate optional `default_timeout_ms` as integer `1..maxTimeoutMs` defaulting to `maxTimeoutMs`;
- validate `rules` as array default `[]`; each entry must be a plain object with only `pattern`, `flags`, `timeout_ms`; `pattern` must be a non-empty trimmed string with no control characters (`\u0000-\u001f`, `\u007f`) and no `\u2028`/`\u2029`; `flags` optional string of allowed `i`, `m`, `s` chars (no `/`? use character subset, no duplicates, default `''`); validate `new RegExp(pattern, flags)` inside try/catch and throw `SowaConfigError` with `CONFIG_INVALID` and `details.field = 'subagents.shell_timeout.rules[<i>].pattern'` (or `.flags`) on failure; `timeout_ms` required integer `1..maxTimeoutMs`;
- return the normalized `subagents` section with `{ maxTimeoutMs, defaultTimeoutMs, rules }` where each rule is `{ pattern, flags, timeoutMs }`.

Do not change `scripts/slice/config.mjs`: its wrapper already returns only `worktree`/`sandbox` and maps `SowaConfigError` to `SliceError`.

- [ ] **Step 4: Run `npm test` and `npm run check`; verify PASS.**

- [ ] **Step 5: Commit**

```bash
git add scripts/config.mjs tests/subagents/config.test.mjs tests/compaction/config.test.mjs tests/compaction/policy.test.mjs
git commit -m "feat(config): add subagent shell timeout section"
```

### Task 2: Shell timeout policy loader, rule builder, and prompt applier

**Files:**
- Create: `scripts/subagents/shell-timeout.mjs`
- Create: `tests/subagents/shell-timeout.test.mjs`

**Interfaces:**
- Consumes: `DEFAULT_SUBAGENTS`, `MAX_SHELL_TIMEOUT_MS`, `loadSowaConfig` from `../config.mjs`; `resolveRepositoryRoot` from `../root.mjs`.
- Produces:
  - `SHELL_TIMEOUT_RULE_MARKER = '<!-- sowa:subagent-shell-timeout -->'`.
  - `MAX_SHELL_TIMEOUT_MS = 3600000` (re-export/imported from config).
  - `DEFAULT_SHELL_TIMEOUT_POLICY` frozen `{ maxTimeoutMs: 3600000, defaultTimeoutMs: 3600000, rules: [] }` (same shape as `config.subagents.shellTimeout`).
  - `loadShellTimeoutPolicy(projectRoot, { logger = console } = {}) -> policy`: `null`/`undefined`/empty or whitespace-only string returns `DEFAULT_SHELL_TIMEOUT_POLICY` with no warning; otherwise resolves repository root with `resolveRepositoryRoot(projectRoot)`, loads config with `loadSowaConfig(root)`, returns `config.subagents.shellTimeout`. Missing `.sowa/config.json` returns defaults with no warning. Any root-resolution/read/parse/schema/regex error logs a `[sowa]` warning via `logger.warn` (never throws, even if logger throws) and returns `DEFAULT_SHELL_TIMEOUT_POLICY`.
  - `buildShellTimeoutRule(policy) -> string`: deterministic markdown block starting with the marker line; contains max/default values in milliseconds, direct `shell` tool requirement, prohibition on Code Mode (`execute`) for shell, explicit integer timeout equal to first matching rule's timeout or default, prohibition on omitting/`0`/other values/exceeding max, `background: true` allowed only for long-running services with explicit timeout and host stopping it at timeout, no wait/poll, foreground-timeout/background-move and service-failure blockers reported using the agent's existing report contract (report section defined by its prompt or final response when no blocker section exists) without inventing a new report heading, and ordered rules rendered with `JSON.stringify(pattern)`, flags, and timeout.
  - `applyShellTimeoutRule(agent, policy) -> agent`: returns a new shallow-copied agent object without mutating input; if `agent.prompt` already contains the marker returns an equivalent copy with the prompt unchanged; otherwise appends `\n\n---\n\n` plus the rule to the trimmed-end prompt, preserving all other agent fields.

- [ ] **Step 1: Write failing tests**

Create `tests/subagents/shell-timeout.test.mjs` with temporary directories and a capturing logger. Cover:

- `DEFAULT_SHELL_TIMEOUT_POLICY` equals `{ maxTimeoutMs: 3600000, defaultTimeoutMs: 3600000, rules: [] }`, is frozen, and `SHELL_TIMEOUT_RULE_MARKER`/`MAX_SHELL_TIMEOUT_MS` have the exact values above.
- `loadShellTimeoutPolicy`: `null`, `undefined`, `''`, and `'   '` return the default policy with zero warnings; a temp directory with no `.sowa/config.json` returns defaults without warnings; a temp root (and a nested subdirectory of it) with a valid `.sowa/config.json` containing custom max/default/rules returns the normalized policy without warnings; invalid JSON, invalid regex, unknown key, and out-of-range timeout each return the default policy and log exactly one warning matching `/^\[sowa\]/`; missing directory, relative path, and non-string `projectRoot` each return defaults with a warning; a logger whose `warn` throws does not cause `loadShellTimeoutPolicy` to throw.
- `buildShellTimeoutRule`: default policy output starts with `SHELL_TIMEOUT_RULE_MARKER`, contains `3600000`, `shell`, `Code Mode`, `execute`, `timeout`, `milliseconds`, `background: true`, `wait`, `poll`, `blocker`, and report-contract wording; custom policy `{ maxTimeoutMs: 1800000, defaultTimeoutMs: 600000, rules: [{ pattern: '^npm test(?:\\s|$)', flags: '', timeoutMs: 900000 }, { pattern: 'playwright', flags: 'i', timeoutMs: 1200000 }] }` includes `1800000`, `600000`, `900000`, `1200000`, JSON.stringify of each pattern, both rule timeouts, flags, and `first matching rule` wording; output is deterministic across two calls and ends with newline; a pattern containing `"`/`\` is rendered via `JSON.stringify` (for a synthetic policy) without breaking the quoted representation.
- `applyShellTimeoutRule`: appending to `{ id: 'a', description: 'd', prompt: 'Base prompt.' }` returns a new object with the same id/description, original input prompt unchanged, output prompt starting with `Base prompt.\n\n---\n\n` and containing marker and rendered rule; applying again to the returned agent leaves prompt unchanged and marker count remains 1; an agent whose prompt already contains the marker keeps its prompt unchanged; all other properties are preserved.

- [ ] **Step 2: Run `npm test`; verify the new tests fail** because `scripts/subagents/shell-timeout.mjs` does not exist.

- [ ] **Step 3: Implement `scripts/subagents/shell-timeout.mjs`**

Implement the exports and behavior in Interfaces. Use `DEFAULT_SUBAGENTS.shellTimeout` (frozen) for `DEFAULT_SHELL_TIMEOUT_POLICY`; keep `MAX_SHELL_TIMEOUT_MS` exported from this module. In the rule builder, render rules in order as a numbered or bulleted list that includes `JSON.stringify(pattern)`, flags (or empty flags), and `timeoutMs`, and state that the first matching rule wins for the full command string. Make warning logging defensive so a throwing logger cannot escape.

- [ ] **Step 4: Run `npm test` and `npm run check`; verify PASS.**

- [ ] **Step 5: Commit**

```bash
git add scripts/subagents/shell-timeout.mjs tests/subagents/shell-timeout.test.mjs
git commit -m "feat(subagents): add shell timeout policy and prompt rule"
```

### Task 3: Inject the rule into agent loading and plugin setup

**Files:**
- Modify: `index.js`
- Create: `tests/subagents/plugin.test.mjs`
- Modify: `tests/slice/plugin-slice.test.mjs`

**Interfaces:**
- Consumes: `DEFAULT_SHELL_TIMEOUT_POLICY`, `SHELL_TIMEOUT_RULE_MARKER`, `applyShellTimeoutRule`, `loadShellTimeoutPolicy` from `./scripts/subagents/shell-timeout.mjs`; existing `loadAgents`, `registerAgents`, `setup`, `isPlainObject`, `isNonEmptyString` in `index.js`.
- Produces:
  - `loadAgents(agentsDir, options)` accepts optional `options.shellTimeoutPolicy` in normalized policy shape `{ maxTimeoutMs, defaultTimeoutMs, rules }`, uses `DEFAULT_SHELL_TIMEOUT_POLICY` when omitted, and returns each agent after `applyShellTimeoutRule`; `parseAgentMarkdown` and raw files are unchanged and no config filesystem read occurs.
  - `setup(ctx, options)` selects one candidate project directory: `options.projectRoot` when it is a non-empty string, else `ctx.location?.directory` when it is a non-empty string, else `null`; calls `loadShellTimeoutPolicy(candidate, { logger })` inside a guarded try/catch (logging `[sowa]` warning on unexpected error and using defaults); passes `shellTimeoutPolicy` to `loadAgents`; all other setup registration/hook/cleanup behavior is unchanged and continues when policy resolution falls back.

- [ ] **Step 1: Write failing tests and update the exact-prompt test**

Create `tests/subagents/plugin.test.mjs` with mock V2 contexts capturing registered agent objects and warnings; include temp project roots with `.sowa/config.json`. Cover:

- `loadAgents()` (default SOWA agents directory): returns all six agents; every prompt contains `SHELL_TIMEOUT_RULE_MARKER` and `3600000`; prompts retain existing agent contract headings; calling `loadAgents(agentsDir, { shellTimeoutPolicy: customPolicy })` on a temp agents fixture appends the custom rule values (`1800000`, `600000`, custom pattern) and does not read any `.sowa/config.json` from the repo or cwd.
- `setup` with `ctx.location = { directory: projectRoot }` and a valid project config with custom `subagents.shell_timeout`: registered agents all include marker, custom max/default, and rules; logger has no `[sowa]` shell-timeout warning.
- `setup` with `options.projectRoot` pointing to a valid project config and `ctx.location.directory` pointing to a different valid config: the `projectRoot` policy is used (candidate precedence).
- `setup` with `options.projectRoot` pointing to a missing directory and `ctx.location.directory` pointing to a valid custom config: logs one `[sowa]` warning, registers agents with the default `3600000` policy, and does not use the `ctx.location` config (first candidate authoritative).
- `setup` with neither `options.projectRoot` nor `ctx.location`: registers agents with the default policy and logs no shell-timeout warning.
- `setup` with an invalid `subagents` config (e.g., bad regex) in a project with valid `compaction.mode: "auto"` and `execution.auto_start: true`: logs a `[sowa]` warning, still registers all agents with the default rule; assert via `resolvePolicyForDirectory` or config behavior that compaction falls back to `manual`/`autoStart: false` (covered in Task 1; here assert warning and default injection).

Update `tests/slice/plugin-slice.test.mjs` test `loadAgents replaces {{SOWA_CLI}} in agent prompts at load time`: import `SHELL_TIMEOUT_RULE_MARKER` from `../../scripts/subagents/shell-timeout.mjs`, keep checking placeholder absence, and assert `agents[0].prompt` starts with the expected placeholder-substituted base prompt followed by `\n\n---\n\n`, contains the marker, and retains the expected base text (replace the old exact-equality assertion accordingly).

- [ ] **Step 2: Run `npm test`; verify the new tests fail** (no rule injection) and the old exact-prompt test is updated for the new expected shape.

- [ ] **Step 3: Implement in `index.js`**

- Import `DEFAULT_SHELL_TIMEOUT_POLICY`, `applyShellTimeoutRule`, and `loadShellTimeoutPolicy` from `./scripts/subagents/shell-timeout.mjs`.
- In `loadAgents`, choose `shellTimeoutPolicy = isPlainObject(options) && isPlainObject(options.shellTimeoutPolicy) ? options.shellTimeoutPolicy : DEFAULT_SHELL_TIMEOUT_POLICY`; parse each agent as today and return `applyShellTimeoutRule(agent, shellTimeoutPolicy)`.
- Add an internal helper resolving the candidate directory with `options.projectRoot` first (non-empty string), then `ctx?.location?.directory` (non-empty string), otherwise `null`.
- In `setup`, before the agent registration `try`, resolve `shellTimeoutPolicy` by calling `loadShellTimeoutPolicy(candidate, { logger })` inside a guarded `try/catch` that logs a `[sowa]` warning and falls back to `DEFAULT_SHELL_TIMEOUT_POLICY`; then call `loadAgents(agentsDir, { sowaRoot, shellTimeoutPolicy })`. Do not change the existing agent registration error isolation or any other setup behavior.

- [ ] **Step 4: Run `npm test` and `npm run check`; verify PASS.**

- [ ] **Step 5: Commit**

```bash
git add index.js tests/subagents/plugin.test.mjs tests/slice/plugin-slice.test.mjs
git commit -m "feat(plugin): inject subagent shell timeout rule at agent load"
```

### Task 4: Documentation, `sowa-config` skill contract, and README

**Files:**
- Modify: `README.md`
- Modify: `skills/sowa-config/SKILL.md`
- Modify: `skills/sowa-config/references/schema.md`
- Modify: `skills/sowa-config/references/assessment.md`
- Modify: `scripts/check-contracts.mjs`
- Modify: `tests/skills/contracts.test.mjs`

**Interfaces:**
- Consumes: existing `SKILL_REQUIRED_TOKENS`, `SKILL_REFERENCE_REQUIRED_TOKENS`, `checkContracts` in `scripts/check-contracts.mjs`; existing `tests/skills/contracts.test.mjs` token-removal helpers.
- Produces:
  - `SKILL_REQUIRED_TOKENS` adds `'subagents.shell_timeout'`.
  - `SKILL_REFERENCE_REQUIRED_TOKENS` becomes:
    - `'references/schema.md'`: existing tokens plus `'subagents.shell_timeout'`, `'max_timeout_ms'`, `'default_timeout_ms'`, `'3600000'`, `'first matching rule'`, `'background: true'`, `'setup'`;
    - `'references/assessment.md'`: existing tokens plus `'subagents.shell_timeout'`, `'max_timeout_ms'`, `'default_timeout_ms'`, `'background: true'`.
  - `README.md` has a new "Subagent Shell Timeout Policy" section documenting the runtime-injected rule, clean `agents/*.md`, config example/defaults/constraints, ordered first-match regex rules, background-service rule, setup-time read timing, invalid-config fallback (including compaction), and prompt-level/live-host caveat.
  - `skills/sowa-config/SKILL.md` describes five configuration sections including `subagents.shell_timeout` and updates the frontmatter description.
  - `skills/sowa-config/references/schema.md` adds `subagents` to allowed top-level keys, documents the complete `subagents.shell_timeout` schema/behavior/reload/failure rules, and updates the full example.
  - `skills/sowa-config/references/assessment.md` adds assessment/recommendation guidance for subagent shell timeouts including ceilings, default, regex rules, and temporary background services.

- [ ] **Step 1: Update/add failing contract tests**

In `tests/skills/contracts.test.mjs`:

- Extend the `checkContracts reports missing required skill tokens` loop to include `'subagents.shell_timeout'` for `skills/sowa-config/SKILL.md`.
- The existing `SKILL_REFERENCE_REQUIRED_TOKENS` loop will pick up the new tokens automatically; ensure `replaceSkillToken` finds each token in the updated fixture references.
- Extend `README documents the sowa-config skill and validation command` (or add a new test) to require README tokens `'subagents.shell_timeout'`, `'max_timeout_ms'`, `'default_timeout_ms'`, `'3600000'`, `'background: true'`, `'Code Mode'`, and `'first matching rule'`.

Run: `npm test`
Expected: FAIL because docs/README/check-contracts do not yet contain the new tokens.

- [ ] **Step 2: Update documentation and contract guard**

- `scripts/check-contracts.mjs`: add the tokens listed in Interfaces to `SKILL_REQUIRED_TOKENS`/`SKILL_REFERENCE_REQUIRED_TOKENS`; keep all existing checks untouched.
- `README.md`: add the "Subagent Shell Timeout Policy" section (after model configuration, before Slice Isolation or near the configuration sections) with:
  - every SOWA subagent prompt receives the rule at load/registration time; `agents/*.md` stay clean;
  - a JSON example with `subagents.shell_timeout` (`max_timeout_ms`, `default_timeout_ms`, ordered `rules` with `pattern`/`flags`/`timeout_ms`), defaults `3600000`/`3600000`/`[]`, ceiling `3600000` that projects may only lower, `default_timeout_ms` defaults to `max_timeout_ms`, flags `i`/`m`/`s`;
  - rule semantics: direct `shell` tool with explicit integer `timeout`, never Code Mode `execute` for shell, no omit/`0`/arbitrary value/above max, first matching rule wins, `background: true` only for long-running services with explicit timeout and host stops it at timeout, no wait/poll, foreground-timeout/background-move and service-failure blockers reported in the agent's existing report section;
  - read at plugin setup/agent registration (edits apply on next plugin setup/agent registration), while compaction/execution remain re-read at decision points;
  - invalid config (including invalid `subagents`) → shared strict load fails: plugin logs `[sowa]` warning, compaction falls back to `manual` + `auto_start: false`, shell-timeout rule falls back to default, agents still register; slice CLI/`config validate` fail closed;
  - prompt-level guidance, live OpenCode V2 host behavior manual/`Not verified`.
- `skills/sowa-config/SKILL.md`: update frontmatter description and body to cover five sections including `subagents.shell_timeout` (keep existing required tokens `{{SOWA_CLI}}`, `config validate`, `.sowa/config.json`, `references/schema.md`, `references/assessment.md`, `explicit confirmation`, `references missing environment variable`; keep the workflow intact, optionally mention asking about timeout rules for long-running commands/services).
- `skills/sowa-config/references/schema.md`: allowed top-level keys include `subagents`; add `### subagents` schema table and behavior for `subagents.shell_timeout` (fields, defaults, ceiling, flags, pattern validation, order/first matching rule, background behavior, setup-time read timing); update "Missing and Invalid Configuration Behavior" with the cross-section plugin fallback and setup-time vs per-decision read distinction; update full example to include `subagents.shell_timeout`.
- `skills/sowa-config/references/assessment.md`: add a checklist item and recommendation-matrix bullets for subagent shell timeout defaults/tightening/regex rules/temporary background services; keep existing tokens.

- [ ] **Step 3: Run `npm test` and `npm run check`; verify PASS.**

- [ ] **Step 4: Commit**

```bash
git add README.md skills/sowa-config/SKILL.md skills/sowa-config/references/schema.md skills/sowa-config/references/assessment.md scripts/check-contracts.mjs tests/skills/contracts.test.mjs
git commit -m "docs(subagents): document subagent shell timeout policy"
```
