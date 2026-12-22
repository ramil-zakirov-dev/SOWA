# SOWA Config Skill and Config Validation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a read-only `config validate` CLI command and a plugin-registered `sowa-config` OpenCode skill that assesses a project, proposes the whole `.sowa/config.json`, writes it after explicit confirmation, and validates it.

**Architecture:** Add `config validate` to `scripts/slice.mjs` reusing the existing `loadConfig` loader for schema and sandbox env-template checks. Add skill loading/parsing and `ctx.skill.transform` registration to `index.js` with graceful degradation and async-safe cleanup. Ship the skill as `skills/sowa-config/SKILL.md` plus two references, guard it in `scripts/check-contracts.mjs`, and document both features in `README.md`.

**Tech Stack:** Node.js >=20 ESM, `node:test`, `node:fs`, `node:path`, OpenCode V2.3.2 plugin contracts (mocked in unit tests).

**Spec:** `docs/superpowers/specs/2026-12-21-sowa-config-skill-design.md`

## Global Constraints

- SOWA stays pure ESM JavaScript with zero runtime dependencies; Node.js `>=20` (`package.json` `engines.node`).
- Do not edit `AGENTS.md`, `package.json`, `.sowa/config.json`, `rules/workflow.md`, `agents/`, `scripts/config.mjs`, or `scripts/slice/config.mjs`.
- All new and modified files are UTF-8 without BOM, LF, final newline (`.gitattributes` `* text=auto eol=lf`); `skills/` content is English.
- Spec and plan documents remain untracked under `docs/`; task commits include only the files listed in each task.
- Code comments and identifiers must not cite specs, plans, docs, ADRs, or checklists; state only the runtime reason.
- `config validate` validates only the configuration file (schema, cross-field rules, and sandbox `${VAR}` availability when sandbox is enabled); it does not check git tracking, `.gitignore`, clean tree, compose files/tokens, `.env` reserved keys, or portproxy helper status. Missing config exits `1` with `CONFIG_NOT_FOUND`; usage errors exit `2`.
- `sowa-config` is loaded from `skills/<id>/SKILL.md` and registered through `ctx.skill.transform`; a missing or non-function `ctx.skill.transform` warns and skips without failing setup.
- `setup` cleanup handles both synchronous throws and rejected Promise disposals, logging `[sowa] skill registration cleanup failed:` without an unhandled rejection.
- Automated tests never invoke a live OpenCode host; live-host skill registration, advertisement, loading, and reference resolution are manual verification and expected `Not verified`.
- Keep all existing slice, lifecycle, guard, CLI, compaction, and contract tests passing; only the intentional harness and fixture updates listed in tasks are allowed.

## Review Focus

1. Partial host skill API: `ctx.skill` exists without a callable `transform` must warn and skip without breaking setup, agents, tools, or hooks — covered by the missing/non-function skill API test in Task 2.
2. Partial skill editor drafts: `get` absent with `add` present, only `update` present, or no supported method must use the defined fallback and warn instead of throwing — covered by the draft API fallback tests in Task 2.
3. Async disposal failure: a `ctx.skill.transform` registration whose `dispose()` returns a rejected Promise must log the cleanup error without an unhandled rejection — covered by the async disposal test in Task 2.
4. Project root resolution for `config validate`: nested working directory inside a git repository, non-git directory with a `.sowa/config.json` ancestor, and directory without configuration must resolve or report the missing path correctly — covered by CLI root-resolution tests in Task 1.
5. Sandbox environment and prerequisite boundary: missing `${VAR}` fails only when sandbox is enabled, a disabled sandbox with the same template passes, and enabled sandbox without a compose file still validates — covered by CLI tests in Task 1.

## Verification Plan

- **Pipeline audit:** `skipped (unchanged since 90e4594899c765dbc3915f7fdd8e0d4e8098bdfc)`. `AGENTS.md` has Task-level/Slice-level sections; `git diff 90e4594899c765dbc3915f7fdd8e0d4e8098bdfc..HEAD --stat -- AGENTS.md package.json .gitattributes` is empty and the checks section was not edited.
- **Slice base:** `9dbf8c113ca032a195a3eb295204100992832e3b` (current HEAD; parent of the Task 1 commit). Isolation is disabled (`worktree.enabled: false`, `sandbox.enabled: false`); work is committed directly on main by the orchestrator after each `task-verifier PASS`.
- **Task-level / Slice-level:** permanent commands from `AGENTS.md` `## Checks` — `npm run check`, `npm test`. Run both for each task and at slice verification; slice verification additionally runs `git diff --check 9dbf8c113ca032a195a3eb295204100992832e3b..HEAD` and the full pipeline.
- **Not applicable:** permanent opt-outs from `AGENTS.md`: install (`none — zero runtime dependencies`), single test (`none — use npm test`), lint/format (`none`), typecheck (`none`), build (`none`), integration/E2E (`none`), CI (`none`).
- **Slice exceptions:** none.
- **Expected Not verified:** live OpenCode V2 host skill registration through `ctx.skill.transform`, skill advertisement, `skill` tool loading of the registered body, and reference file resolution are manual verification and not covered by automated tests; automated tests mock the host. The orchestrator may perform a disposable live smoke if available; otherwise this remains an explicit expected `Not verified` item per spec acceptance criterion 7.

---

### Task 1: Read-only `config validate` CLI command

**Files:**
- Modify: `scripts/slice.mjs`
- Modify: `README.md`
- Test: `tests/slice/config-cli.test.mjs`

**Interfaces:**
- Consumes: `loadConfig(mainRoot, { env })` from `scripts/slice/config.mjs` (validates full schema through `scripts/config.mjs`, checks `sandbox.env` `${VAR}` availability only when sandbox is enabled, returns `{ filePresent, worktree, sandbox }`); `resolveRepositoryRoot(startDir)` from `scripts/root.mjs`; `SliceError` from `scripts/slice/errors.mjs`; `parseOptions`, `UsageError`, `runCli` in `scripts/slice.mjs`.
- Produces: CLI group `config` with action `validate`; usage line `node scripts/slice.mjs config validate`; success stdout `SOWA configuration is valid: <configPath>\n` and exit `0`; missing file throws `SliceError` code `CONFIG_NOT_FOUND` message `No SOWA configuration file found at <configPath>` (exit `1`); validator/loader/env errors exit `1` with their message; usage errors exit `2`.

- [ ] **Step 1: Write failing CLI tests**

Create `tests/slice/config-cli.test.mjs`. Use `runCli` from `../../scripts/slice.mjs` with captured stdout/stderr and temporary directories (`fs.mkdtempSync`, `t.after` cleanup). Include a helper to write `.sowa/config.json`. Tests:

- valid config with `worktree`, `sandbox` (with env var set), `compaction`, `execution` exits `0`, stdout matches `/SOWA configuration is valid:/` and includes the resolved config path;
- missing config exits `1`, stderr matches `/No SOWA configuration file found at/` and includes the path;
- invalid JSON exits `1` with the parse error message; unknown key, wrong type, `sandbox.enabled` without `worktree.enabled`, and `execution.auto_start` without `compaction.mode: "auto"` each exit `1` with the validator message;
- sandbox enabled with `env: { DSN: 'postgres://${DB_PASS}@{ip}:5432/{project}' }`: missing `DB_PASS` in injected `env` exits `1` and stderr names `DB_PASS`; with `DB_PASS` present exits `0`; sandbox disabled with the same template and no `DB_PASS` exits `0`;
- sandbox enabled with valid schema and available env variables but no compose file exits `0`;
- nested directory inside a git repository fixture (`git init` as in `cli.test.mjs`) resolves the root config; nested directory in a non-git tree with `.sowa/config.json` in an ancestor resolves that ancestor; directory without config exits `1`;
- unknown option `--json`, unexpected positional argument, missing action (`config`), and unknown action (`config show`) exit `2` and usage errors contain `config validate` (for action/option errors, stderr includes `USAGE` text with the new line);
- command is read-only: missing config directory is unchanged after failure; valid config file bytes and directory entries are unchanged after success;
- README includes the `config validate` command documentation token.

Run: `npm test`
Expected: FAIL because `config` group and command are unknown.

- [ ] **Step 2: Implement `config validate` in `scripts/slice.mjs`**

Add imports for `loadConfig` from `./slice/config.mjs` and `resolveRepositoryRoot` from `./root.mjs`. Add the usage line `node scripts/slice.mjs config validate` to `USAGE`. Add `runConfigAction(action, rest, context)`:

- for `action === 'validate'`: call `parseOptions(rest, {}, 'config validate')`; resolve `root = resolveRepositoryRoot(context.cwd)`; compute `configPath = path.join(root, '.sowa', 'config.json')`; call `loadConfig(root, { env: context.env })`; if `!config || config.filePresent !== true`, throw `new SliceError(\`No SOWA configuration file found at ${configPath}\`, { code: 'CONFIG_NOT_FOUND' })`; write `SOWA configuration is valid: ${configPath}\n` to `context.writeOut`; return `0`;
- for any other action, throw `new UsageError(\`Unknown config action "${action}".\`)`.

In `dispatch`, add a `config` group: if `argv.length < 2` throw `new UsageError('Missing config action.')`, otherwise call `runConfigAction(argv[1], argv.slice(2), context)`.

- [ ] **Step 3: Update `README.md` CLI documentation**

Add `config validate` to the CLI command list in the Slice Isolation section and document that `node scripts/slice.mjs config validate` is read-only, resolves the project root from the current directory (nearest git root or nearest `.sowa/config.json` ancestor), validates the config file schema/cross-field rules and sandbox `${VAR}` availability when sandbox is enabled, and does not check slice-start prerequisites such as committed config/compose files or compose port tokens.

- [ ] **Step 4: Run tests and checks**

Run: `npm test`
Expected: PASS.
Run: `npm run check`
Expected: PASS with existing `sowa check-contracts: ok` output.

- [ ] **Step 5: Commit**

```bash
git add scripts/slice.mjs tests/slice/config-cli.test.mjs README.md
git commit -m "feat(config): add read-only config validate CLI command"
```

### Task 2: Plugin skill loader, parser, and registration

**Files:**
- Modify: `index.js`
- Modify: `tests/compaction/plugin.test.mjs`
- Test: `tests/skills/plugin-skill.test.mjs`

**Interfaces:**
- Consumes: existing `resolveCliForLoadOptions`, `replaceCliPlaceholder`, `unquote`, and `__dirname` in `index.js`; temporary skill fixture directories in tests.
- Produces:
  - `export function parseSkillMarkdown(raw, id)` -> `{ id, name, description, content }`; requires flat YAML frontmatter with non-empty `name` and `description` and non-empty body; throws `Skill "<id>" is missing YAML frontmatter.`, `Skill "<id>" is missing required frontmatter field "name".`, `Skill "<id>" is missing required frontmatter field "description".`, or `Skill "<id>" has an empty skill body.` accordingly.
  - `export function loadSkills(skillsDir = DEFAULT_SKILLS_DIR, options = {})` -> `Promise`-free array of `{ id, name, description, path, content }` sorted by skill id; `path` is the absolute path to `SKILL.md`; `content` has `{{SOWA_CLI}}` replaced via `replaceCliPlaceholder(..., resolveCliForLoadOptions(options))`; missing `skillsDir` returns `[]`; only immediate subdirectories containing a regular `SKILL.md` are loaded.
  - `export async function registerSkills(ctx, skills, { logger = console } = {})` -> `{ registered: string[], dispose?: Function }`; missing/non-function `ctx.skill?.transform` warns `[sowa] ctx.skill.transform is unavailable; skipping skill registration` and returns `{ registered: [] }`; transform callback uses draft fallback order: `get`+`update` when `draft.get(id)` returns an entry, else `add` when available, else `update` when available, else warn `[sowa] skill draft API unsupported; skipped "<id>"`; per-skill rejection logs `[sowa] skill "<id>" rejected by host, skipping:` and skips only that skill; transform rejection propagates; `dispose` normalized from transform result function or object `.dispose` like `registerSliceTools`.
  - `setup(ctx, options)` adds `skillsDir = options.skillsDir ?? DEFAULT_SKILLS_DIR`, loads and registers skills after agent registration in an isolated `try/catch` logging `[sowa] skill registration failed:` on failure, and disposes the skill registration in cleanup, catching synchronous throws and attaching a rejection handler for thenable results logging `[sowa] skill registration cleanup failed:`.

- [ ] **Step 1: Write failing skill tests and update compaction harness**

Create `tests/skills/plugin-skill.test.mjs` with temporary skill directories and mock V2 contexts. Cover:

- `parseSkillMarkdown` with CRLF, quoted values, and `#` comments returns fields/trimmed body; missing frontmatter, name, description, and empty body each throw matching the error text above;
- `loadSkills` loads a temp skill directory (`demo/SKILL.md`), returns absolute existing `path`, substituted CLI content matching `/^node ".+scripts[\\/]slice\\.mjs"$/` and no `{{SOWA_CLI}}`, ignores files and directories without `SKILL.md`, sorts multiple skills by id, and returns `[]` for a missing directory;
- `registerSkills` with a mock transform editor:
  - `add`-only draft registers each skill and returns `registered` ids;
  - `get`/`update` draft with an existing id calls `update` and not `add`;
  - draft without `get` but with `add` uses `add`;
  - draft without `get`/`add` but with `update` uses `update`;
  - draft with none of `get`/`add`/`update` warns with `skill draft API unsupported` and returns empty `registered`;
  - one skill throwing in `add` still registers later skills and logs `[sowa] skill` with the failed id;
  - missing `ctx.skill` or non-function `transform` warns `ctx.skill.transform is unavailable` and returns empty `registered`;
  - transform rejection rejects the returned Promise;
  - transform returning a function or an object with `dispose()` exposes a working `dispose`.
- `setup` integration with mock `ctx` (`agent`, `tool`, `session.hook/get`, `skill.transform`) and `skillsDir` fixture: registers agents, tools, hooks, and the skill; cleanup invokes dispose; `skillsDir` missing leaves other registrations working; transform rejection logs `[sowa] skill registration failed:` and other registrations still happen; cleanup with a dispose that throws synchronously logs `[sowa] skill registration cleanup failed:` and does not throw; cleanup with a dispose returning `Promise.reject(new Error('boom'))` logs the same cleanup error after flushing microtasks and produces no unhandled rejection.

Update `tests/compaction/plugin.test.mjs` `createHarness`: add a mock `ctx.skill` (unless `options.noSkill`) with `transform: async (fn) => { const added = []; fn({ add: (skill) => added.push(skill.id) }); registeredSkills.splice(0, registeredSkills.length, ...added); }` and return `registeredSkills` in the harness object, so existing warning-count assertions such as `warnings.length === 0` stay valid. Do not add `noSkill` behavior assertions that collide with existing tests; missing-API coverage lives in the new skill test file.

Run: `npm test`
Expected: FAIL because `parseSkillMarkdown`, `loadSkills`, and `registerSkills` are not exported and setup does not register skills.

- [ ] **Step 2: Implement loading, parsing, registration, and setup integration in `index.js`**

Add `const DEFAULT_SKILLS_DIR = path.join(__dirname, 'skills');` and implement `parseSkillMarkdown`, `loadSkills`, and `registerSkills` with the signatures and behavior in Interfaces. In `setup`:

- read `const skillsDir = options.skillsDir ?? DEFAULT_SKILLS_DIR;`;
- after the agent registration `try/catch`, add `let skillRegistration = { registered: [] };` and an isolated `try/catch` that calls `loadSkills(skillsDir, { sowaRoot })` and `registerSkills(ctx, skills, { logger })`, assigning the result to `skillRegistration`, logging `[sowa] skill registration failed:` on error;
- in the returned cleanup, after existing disposals, dispose `skillRegistration` inside a `try/catch`; if `dispose()` returns a thenable, attach `.catch((err) => logger.error('[sowa] skill registration cleanup failed:', err))`; synchronous throws are caught and logged with the same message;
- keep V1-shaped early return, agent registration, slice tools, compaction tool, and hooks unchanged.

- [ ] **Step 3: Run tests and checks**

Run: `npm test`
Expected: PASS.
Run: `npm run check`
Expected: PASS with existing `sowa check-contracts: ok` output.

- [ ] **Step 4: Commit**

```bash
git add index.js tests/skills/plugin-skill.test.mjs tests/compaction/plugin.test.mjs
git commit -m "feat(skills): load and register SOWA skills from plugin"
```

### Task 3: `sowa-config` skill content, contract guard, and README skill docs

**Files:**
- Create: `skills/sowa-config/SKILL.md`
- Create: `skills/sowa-config/references/schema.md`
- Create: `skills/sowa-config/references/assessment.md`
- Modify: `scripts/check-contracts.mjs`
- Modify: `tests/slice/contracts.test.mjs`
- Modify: `tests/compaction/contracts.test.mjs`
- Modify: `tests/skills/plugin-skill.test.mjs`
- Create: `tests/skills/contracts.test.mjs`
- Modify: `README.md`

**Interfaces:**
- Consumes: `parseSkillMarkdown` and `loadSkills` exported from `index.js` (Task 2); CLI `config validate` documented in Task 1; `FORBIDDEN_PATTERNS` and `checkTextHygiene` in `scripts/check-contracts.mjs`.
- Produces: skill directory `skills/sowa-config/` with `SKILL.md` frontmatter `name: SOWA Configuration` and a trigger-oriented `description`; `SKILL.md` body contains exact tokens `{{SOWA_CLI}}`, `config validate`, `.sowa/config.json`, `references/schema.md`, `references/assessment.md`, `explicit confirmation`, and `references missing environment variable`; references exist and contain no `{{SOWA_CLI}}`; `checkContracts` validates skills and prints `sowa check-contracts: ok (6 agents, 1 skill, workflow.md)`; `loadSkills()` with defaults returns the repository `sowa-config` skill.

- [ ] **Step 1: Create skill content**

Write the three English Markdown files with LF endings:

- `skills/sowa-config/SKILL.md`:
  - frontmatter `name: SOWA Configuration` and a description covering setting up, configuring, enabling, reviewing, or fixing SOWA in a project (worktree isolation, WSL Podman sandbox, compaction policy, auto-start execution);
  - body states the scope is the whole `.sowa/config.json`; requires reading `references/schema.md` and `references/assessment.md`; hard rules include inspecting the project, never inventing keys/values, writing only `.sowa/config.json` (creating `.sowa/` if needed) and only after `explicit confirmation`, no secrets (use `${VAR}` templates and report required variables), not running installers/slice lifecycle or editing other project files, pretty JSON with two-space indentation and trailing newline, report in the user's language;
  - workflow steps: (1) assess read-only using the project root, existing config validation with `{{SOWA_CLI}} config validate`, repository shape, `.gitignore`, compose file rules, tracked status, env names, and workflow artifacts; (2) ask only for decisions the project cannot answer; (3) propose exact JSON, rationale, prerequisites/risks, follow-ups, and ask for `explicit confirmation`; (4) on confirmation create/update `.sowa/config.json` preserving unrelated valid settings and diagnose invalid existing config first; (5) run `{{SOWA_CLI}} config validate`, report validation path/result/follow-ups; if the error contains `references missing environment variable <NAME>` (code `CONFIG_MISSING_ENV`), do not rewrite or weaken the sandbox section, keep the schema-valid file, report the missing variable as an external prerequisite, and ask whether to keep sandbox enabled or configure the variable; other post-write validation failures do not claim success and fix mechanical mistakes or re-propose semantic changes; (6) on decline do not write and revise after user input;
  - follow-ups when isolation/sandbox enabled: commit `.sowa/config.json` and compose file at HEAD, keep `.worktrees/` committed in `.gitignore`, clean main tree at slice start, export required `${VAR}` variables, and report `{{SOWA_CLI}} portproxy install` when the helper is needed without running it;
  - references section pointing to `references/schema.md` and `references/assessment.md`.
- `skills/sowa-config/references/schema.md`: full schema details for all four sections (JSON keys, types, defaults, constraints, cross-field rules, template tokens `${VAR}`, `{ip}`, `{project}`, reserved env keys, invalid/missing config behavior in plugin vs slice CLI, minimal and full valid examples), external prerequisites (git, `.worktrees/` in committed `.gitignore`, clean tree, tracked `.sowa/config.json` and compose at HEAD, compose rules: inside repo root, no `extends`/`include`, no `LOOPBACK_IP` outside comments, TCP-only exact `${SOWA_HOST_PORT_<numeric port 1..65535>:?<message>}` tokens, no reserved keys in adjacent `.env`, WSL Podman, portproxy helper install/version, sandbox env availability, `config validate` scope only file validity), and config re-read without reload. Defer the validation command to `SKILL.md` and never include `{{SOWA_CLI}}`.
- `skills/sowa-config/references/assessment.md`: read-only assessment checklist (git root/non-git, existing config validation, `.gitignore`, compose token/unsupported-key/`.env` rules, tracked status of config and compose, env variable names via `.env.example` or asking without printing secrets, sandbox readiness prerequisites, monorepo root, workflow artifacts), recommendation matrix (safe defaults first: `manual`, `host`, `auto_start: false`, isolation disabled; when to recommend worktree; when sandbox is realistic; `manual`/`auto`/`off`; `auto_start: true` only on explicit user desire with the plan-approval risk stated; `worktree.copy` for untracked files needed in worktrees), proposal format with `explicit confirmation` question, validation handling separating schema failures from `CONFIG_MISSING_ENV` / `references missing environment variable`, and write protocol. Never include `{{SOWA_CLI}}`.

- [ ] **Step 2: Write failing contract and repository-skill tests**

Create `tests/skills/contracts.test.mjs` with a fixture helper copying `agents/`, `rules/`, and `skills/` from the repository into a temp root (`fs.cpSync(..., { recursive: true })` for `skills/`). Tests:

- `checkContracts()` and `checkContracts({ root: REPO_ROOT })` return `[]`; CLI success output `/sowa check-contracts: ok/`;
- fixture mutations produce errors: remove `skills/` -> error mentions `skills/` missing; remove `skills/sowa-config/SKILL.md` -> missing skill error; add `skills/extra/SKILL.md` -> unexpected skill error; rewrite `SKILL.md` without `description` -> parse error mentioning skill id; blank body -> empty body error; remove token `config validate` or `explicit confirmation` -> missing required token error naming token; remove a reference file -> missing reference error; inject a forbidden pattern such as `C:\Users\demo` or `opencode-go/` in a skill Markdown file -> forbidden pattern error; inject `{{SOWA_CLI}}` into `references/schema.md` -> forbidden placeholder error;
- README includes `sowa-config`, `config validate`, and `ctx.skill.transform`.

Add to `tests/skills/plugin-skill.test.mjs`:

- `loadSkills()` with defaults returns one skill with `id === 'sowa-config'`, non-empty `name`/`description`, absolute existing `path` ending in `skills/sowa-config/SKILL.md`, content containing a substituted CLI invocation and no `{{SOWA_CLI}}`, and `references/schema.md` and `references/assessment.md` existing;
- `setup` with mock V2 `ctx` and default `skillsDir` registers skill id `sowa-config` via the mock `ctx.skill.transform`.

Run: `npm test`
Expected: FAIL because `skills/` is missing and `checkContracts` does not validate skills.

- [ ] **Step 3: Extend `scripts/check-contracts.mjs`**

Import `parseSkillMarkdown` from `../index.js`. Add `EXPECTED_SKILLS = ['sowa-config']`, `SKILL_REQUIRED_TOKENS = ['{{SOWA_CLI}}', 'config validate', '.sowa/config.json', 'references/schema.md', 'references/assessment.md', 'explicit confirmation', 'references missing environment variable']`, and `SKILL_REFERENCE_FILES = ['references/schema.md', 'references/assessment.md']`. In `checkContracts`:

- validate `skills/` directory existence (`skills/: directory missing`);
- derive actual skill ids from immediate subdirectories containing `SKILL.md`; report missing expected (`skills/<id>/SKILL.md: missing`) and unexpected (`skills/<id>/SKILL.md: unexpected skill not registered in contract check`);
- for each expected skill: read `SKILL.md`, run `checkTextHygiene` with relative path `skills/<id>/SKILL.md`, parse with `parseSkillMarkdown(raw, id)` (on error push `skills/<id>/SKILL.md: <message>`), verify each required token and report `skills/<id>/SKILL.md: missing required token "<token>"`, verify each reference file is a regular file and report `skills/<id>/<ref>: missing`;
- recursively walk all files under `skills/` (sorted): for `.md` files run `checkTextHygiene` with forward-slash relative path; for files under a `references` directory check for the literal `{{SOWA_CLI}}` and report `<relPath>: forbidden {{SOWA_CLI}} placeholder in references`;
- update success output to include the skill count with singular/plural formatting, producing `sowa check-contracts: ok (6 agents, 1 skill, workflow.md)` for this repository.

- [ ] **Step 4: Update contract test fixtures and README**

In `tests/slice/contracts.test.mjs` and `tests/compaction/contracts.test.mjs`, extend `makeFixtureRoot` to copy `skills/` with `fs.cpSync(path.join(REPO_ROOT, 'skills'), path.join(dir, 'skills'), { recursive: true })`.

In `README.md`, add a section documenting the plugin-registered `sowa-config` skill: plugin registers it via `ctx.skill.transform` (hosts without the skill API log a warning and skip registration); it covers the whole `.sowa/config.json`, assesses the project, proposes a configuration, requires explicit user confirmation, writes or updates only `.sowa/config.json`, and validates with `config validate`; mention references `skills/sowa-config/references/schema.md` and `assessment.md`; state that live host skill registration/discovery is manual verification (`Not verified`). Keep existing README contract tokens unchanged.

- [ ] **Step 5: Run tests and checks**

Run: `npm test`
Expected: PASS.
Run: `npm run check`
Expected: `sowa check-contracts: ok (6 agents, 1 skill, workflow.md)`.

- [ ] **Step 6: Commit**

```bash
git add skills/sowa-config/SKILL.md skills/sowa-config/references/schema.md skills/sowa-config/references/assessment.md scripts/check-contracts.mjs tests/slice/contracts.test.mjs tests/compaction/contracts.test.mjs tests/skills/contracts.test.mjs tests/skills/plugin-skill.test.mjs README.md
git commit -m "feat(skills): add sowa-config skill and contract guard"
```
