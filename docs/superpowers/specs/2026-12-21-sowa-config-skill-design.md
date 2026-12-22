# SOWA Config Skill and Config Validation Design

## Context and Intent

SOWA configures optional workflow behavior in a consumer repository through a
single committed `.sowa/config.json` with four sections: `worktree`, `sandbox`,
`compaction`, and `execution`. The schema is strict and cross-constrained
(`scripts/config.mjs`), and the error cost depends on the consumer: the plugin
compaction policy logs a warning and falls back to manual/default behavior,
while the slice CLI and tools fail closed. The repository currently has no
skills; `setup(ctx)` registers six subagents, slice tools, `sowa_compact`, and
session hooks, but does not use `ctx.skill`. A user asking an OpenCode agent to
"set up SOWA in this project" has no guided workflow and must assemble the
configuration by reading `README.md` and the validator source.

OpenCode V2 exposes `ctx.skill.transform`, where a plugin can inspect, add,
update, or remove skills. A `Skill.Info` requires `id`, `name`, absolute `path`,
and `content`, and accepts `description` and `autoinvoke`. OpenCode advertises
skills with a description to the model at each step; the model loads a skill on
demand through the `skill` tool, which adds the skill body to the conversation
and provides the skill base directory and a sample of supporting files. This
lets SOWA ship a skill from the plugin itself without writing skill files into
every consumer project.

The owner wants an OpenCode skill in the SOWA plugin that covers the whole
`.sowa/config.json`: it assesses the user's project for SOWA workflow
integration, recommends the best configuration with rationale and
prerequisites, asks the user to confirm, and then the agent creates or updates
`.sowa/config.json` itself and validates the result.

This is a single isolated slice of SOWA; stage framing is not applicable (no
multi-slice stage). Spec and plan documents remain untracked under `docs/`;
task commits include only the files listed in each task. The SOWA repository's
own `.sowa/config.json` is not modified.

## Goals

- Register one OpenCode skill, `sowa-config`, from the SOWA plugin through
  `ctx.skill.transform`; it must degrade gracefully when the host lacks the
  skill API and must not break setup or other registrations.
- Ship skill content as a directory in the SOWA repository
  (`skills/sowa-config/SKILL.md` plus `references/schema.md` and
  `references/assessment.md`), loaded by the plugin with `{{SOWA_CLI}}`
  substitution and registered with an absolute `path` to the real `SKILL.md`.
- Make `SKILL.md` instruct the agent to: assess the project read-only; propose
  a complete `.sowa/config.json` covering all four sections with rationale,
  risks, and follow-up manual steps; wait for explicit user confirmation; then
  create or update `.sowa/config.json` and validate it deterministically.
- Add a read-only CLI subcommand `config validate` to `scripts/slice.mjs` that
  reuses the existing config loader and validator, checks sandbox template
  environment availability when the sandbox is enabled, and returns exit code
  `0` for a valid file, `1` for a missing/invalid config, and `2` for usage
  errors.
- Extend `scripts/check-contracts.mjs` and tests so the skill contract, hygiene,
  and required instructions are guarded like agents and workflow rules.
- Document the skill and `config validate` in `README.md`; keep the existing
  workflow rules, agents, config schema, and validator semantics unchanged.
- Keep the skill assessment agent-driven through shell/read tools already
  available to the main agent; do not add a subagent or a new plugin tool for
  project assessment.

## Non-Goals

- Configuring OpenCode agent models, reasoning variants, or `opencode.jsonc`;
  that is not part of `.sowa/config.json`.
- Installing WSL, Podman, a portproxy helper, or running slice lifecycle
  commands; the skill may recommend exact commands but must not run them as
  part of configuration.
- Editing `.gitignore`, compose files, `.env` files, or any other project file;
  the skill writes only `.sowa/config.json` (plus its parent directory) after
  confirmation and reports required external changes as follow-ups.
- Changing the `.sowa/config.json` schema, defaults, validation rules, plugin
  policy resolution, or invalid-config fallback behavior.
- Adding plugin tools, agents, session hooks, workflow bootstrap tokens, or
  changes to `rules/workflow.md`.
- Auto-invoking the skill or changing skill permissions for SOWA subagents.
- Live-host automated tests: unit tests mock `ctx.skill.transform`; skill
  registration, advertisement, loading, and reference resolution on the running
  OpenCode V2 host remain manual verification.

## Constraints and Verified Facts

- SOWA is pure ESM JavaScript with zero runtime dependencies, Node.js `>=20`,
  `node:test`, and permanent checks `npm run check` (`scripts/check-contracts.mjs`)
  and `npm test` from `AGENTS.md`. New and modified files are UTF-8 without BOM,
  LF, final newline. Code comments must not cite documentation, specs, plans, or
  checklists.
- Config schema facts from `scripts/config.mjs` (`validateSowaConfigObject`,
  `loadSowaConfig`, `SowaConfigError`, `parseTemplate`):
  - `loadSowaConfig(root)` reads `<root>/.sowa/config.json`, strips an optional
    UTF-8 BOM, returns `{ filePresent: false, ...defaults }` when the file is
    absent, throws `SowaConfigError` with code `CONFIG_PARSE_ERROR` on invalid
    JSON, and validates all fields strictly; missing file is not an error in
    the loader.
  - Top-level keys allowed: `worktree`, `sandbox`, `compaction`, `execution`;
    all optional, all must be objects; unknown keys are rejected at every level.
  - `worktree`: `enabled` boolean default `false`; `copy` array of non-empty
    path strings default `[]`.
  - `sandbox`: `enabled` boolean default `false`; `runtime` only `"wsl-podman"`
    (default); `wsl_distro` non-empty string or `null` default `null`;
    `compose_file` non-empty string default `"docker-compose.yml"`;
    `health_service` non-empty string or `null` default `null`;
    `health_timeout` positive finite number of seconds default `60`; `env`
    object of valid variable names to string templates default `{}`;
    `teardown.on_verified_closed` default `"volumes"`, `teardown.on_failed`
    default `"containers"`, both from `volumes | containers | none`;
    `sandbox.enabled: true` requires `worktree.enabled: true`.
  - `sandbox.env`: keys match `^[A-Za-z_][A-Za-z0-9_]*$`; keys
    `LOOPBACK_IP` and `COMPOSE_PROJECT_NAME` are reserved case-insensitively;
    values are strings with `${VAR}` (valid variable name), `{ip}`, and
    `{project}` tokens only; malformed or unknown tokens are rejected at
    validation time.
  - `compaction`: `mode` from `manual | auto | off` default `manual`;
    `method` only `"host"` default `"host"`.
  - `execution`: `auto_start` boolean default `false`;
    `execution.auto_start: true` requires `compaction.mode: "auto"`.
- Config loading and error behavior:
  - Plugin compaction policy (`scripts/compaction/policy.mjs`) uses
    `loadSowaConfig(root)` after resolving the repository root; any read,
    parse, or validation error logs a `[sowa]` warning and falls back to
    `manual` / `auto_start: false` without breaking setup.
  - Slice preflight (`scripts/slice/config.mjs` `loadConfig`) also rejects
    missing `${VAR}` environment variables referenced by `sandbox.env` when
    `sandbox.enabled` is true, with `sandbox.env.<KEY> references missing
    environment variable <NAME>` and code `CONFIG_MISSING_ENV`; it skips the
    environment check when the sandbox is disabled.
  - Slice CLI and tools fail closed on invalid configuration with actionable
    messages.
- External prerequisites documented in `README.md` and enforced by slice
  lifecycle code:
  - Worktree isolation requires a git repository; `.worktrees/` must be
    committed in `.gitignore`; the main working tree must be clean except for
    the new untracked spec and plan at slice start; `.sowa/config.json` must be
    committed at HEAD in the main working tree before `slice start`
    (`CONFIG_NOT_TRACKED`); worktrees live at `.worktrees/<slice-id>` on branch
    `feat/<slice-id>`; `worktree.copy` lists paths copied into the worktree.
  - Sandbox requires worktree isolation, Windows WSL Podman, a portproxy helper
    that is installed and version-matching at slice start
    (`PORTROXY_HELPER_MISSING` / `PORTROXY_HELPER_VERSION_MISMATCH`; install
    with the elevated SOWA CLI `portproxy install` command), and a compose file
    that passes slice preflight:
    - `sandbox.compose_file` is a repo-relative path resolving inside the
      repository root to an existing regular file and must be tracked at HEAD
      in the main working tree before `slice start` (`COMPOSE_NOT_TRACKED`);
    - the compose file is a single self-contained file: `extends:` and
      `include:` keys are rejected (`COMPOSE_UNSUPPORTED_KEY`), `LOOPBACK_IP`
      outside a comment is rejected (`COMPOSE_LOOPBACK_IP`), and UDP lines with
      SOWA host-port tokens are rejected (`COMPOSE_UDP_UNSUPPORTED`);
    - host ports must be published as exact tokens
      `${SOWA_HOST_PORT_<port>:?<message>}` with a numeric TCP logical port
      `1..65535` (`COMPOSE_INVALID_TOKEN` / `COMPOSE_PORT_RANGE`), for example
      `127.0.0.1:${SOWA_HOST_PORT_5432:?postgres port}`; `$$` escaping and
      unbraced forms are rejected; `README.md` says `<logical>` but the
      validator requires a numeric port;
    - a `.env` file next to the compose file must not declare
      `LOOPBACK_IP`, `COMPOSE_PROJECT_NAME`, or `SOWA_HOST_PORT_*`
      (`COMPOSE_DOTENV_MANAGED_KEY`);
    - `${VAR}` environment variables referenced by `sandbox.env` must exist in
      the environment at slice preflight (`CONFIG_MISSING_ENV`).
  - Compaction and execution apply in every repository shape, including
    non-git directories and git repositories with isolation disabled; config
    is re-read at each decision point, so edits apply without a plugin reload.
  - Tracking, `.gitignore`, clean-tree, compose, and portproxy checks are
    slice-start preconditions, not part of `.sowa/config.json` schema validity;
    `config validate` does not enforce them (see CLI scope decision below).
- OpenCode V2 skill plugin facts (server plugin documentation and OpenAPI):
  - `ctx.skill.transform(callback)` registers a synchronous transform editor
    with `list()`, `get(id)`, `add(skill)`, `update(id, update)`, and
    `remove(id)`; the call returns a `Registration` whose `dispose()` returns a
    Promise (`Promise<Registration>` and `dispose(): Promise<void>` in the V2
    API); a synchronous `try/catch` alone does not catch a rejected dispose.
  - `Skill.Info` required fields: `id` (string), `name` (string), `path`
    (absolute path), `content` (SKILL.md body); optional `description` and
    `autoinvoke`; additional properties are rejected by the schema.
  - Skills are advertised by description and loaded through the `skill` tool;
    supporting files are not loaded automatically and are read by the agent
    relative to the skill's base directory. Only the registered `content`
    string is substituted by the plugin; files on disk (references) are read
    as-is, so `{{SOWA_CLI}}` substitution is valid only in `SKILL.md`.
- Existing compaction plugin tests:
  - `tests/compaction/plugin.test.mjs` `createHarness` calls `setup(ctx)`
    without `ctx.skill`, and at least one test asserts `h.warnings.length === 0`
    after setup; the new missing-skill-API warning requires the harness to
    provide a mock `ctx.skill.transform` so existing assertions stay valid, with
    the missing-API warning covered by dedicated tests.
- `scripts/slice.mjs` facts:
  - CLI groups are dispatched in `dispatch(argv, context)` (`slice`,
    `portproxy`); unknown groups/actions and invalid options raise
    `UsageError`, which prints the message plus `USAGE` to stderr and returns
    exit code `2`; other errors print their message to stderr and return `1`.
  - `runCli(argv, options)` accepts injected `cwd`, `env`, `stdout`, `stderr`,
    and dependency hooks for tests.
  - `resolveRepositoryRoot(startDir)` from `scripts/root.mjs` resolves the
    nearest ancestor with `.git` (directory or file), else the nearest ancestor
    with a regular `.sowa/config.json`, else the start directory; it is the
    shared resolver used by compaction, slice tools, and the guard.
- `scripts/check-contracts.mjs` facts:
  - It validates the exact `agents/` set, agent frontmatter/permissions/report
    sections/tokens, the workflow token sets, and forbidden text patterns
    (hardcoded model frontmatter, provider slug, Windows/macOS user paths).
    It currently prints `sowa check-contracts: ok (6 agents, workflow.md)`.
  - Existing contract tests build fixture roots by copying only `agents/` and
    `rules/`; extending the guard to require `skills/sowa-config` requires
    those fixtures to copy the skills tree as well.

## Approaches Considered

- **Skill scope:** whole `.sowa/config.json` chosen (owner decision) because
  all four sections are one schema with shared validation and cross-field
  dependencies, and users need one entry point for any SOWA configuration;
  isolation-only or two separate skills were rejected as incomplete and prone
  to ambiguity/duplication.
- **Result validation:** deterministic CLI subcommand `config validate`
  reusing the existing config loader/validator chosen; prompt-only
  self-validation was rejected because the schema would be duplicated in prose
  with drift risk and no runtime verification; a plugin tool validator was
  rejected as heavier than the CLI, dependent on plugin runtime/session, and
  duplicating CLI access.
- **Skill packaging and delivery:** `skills/sowa-config/` directory in the SOWA
  repository loaded and registered by the plugin via `ctx.skill.transform`
  chosen; a single large inline skill constant was rejected as loading the
  whole schema into every invocation; shipping `.opencode/skills` files in
  consumer projects was rejected because SOWA is installed as a plugin and
  must not write into consumer projects.
- **Project assessment:** agent-driven instructions in `SKILL.md` plus a
  detailed assessment reference, using existing read/glob/grep/shell tools and
  targeted user questions; a deterministic project analyzer or dedicated
  subagent was rejected as over-engineering for a configuration advisory
  workflow.
- **CLI validation scope (owner decision):** `config validate` validates only
  the configuration file (schema, cross-field rules, and sandbox `${VAR}`
  availability). Slice-start preconditions such as tracked `.sowa/config.json`
  or compose files, compose token validity, `.gitignore`, clean tree, and
  portproxy helper status are checked during the skill's project assessment and
  reported as follow-up manual steps rather than by `config validate`; folding
  slice-preflight checks into the CLI was rejected because freshly written
  config/compose files would fail before the user commits them and because it
  would duplicate lifecycle preflight logic.

## Design

### 1. Skill content (`skills/sowa-config/`)

Add three Markdown files in English, LF, UTF-8:

- `skills/sowa-config/SKILL.md`
  - Frontmatter:
    - `name: SOWA Configuration`
    - `description`: concise trigger summary covering setting up, configuring,
      enabling, reviewing, or fixing SOWA in a project, including worktree
      isolation, WSL Podman sandbox, compaction policy, and auto-start
      execution.
  - Body:
    - Purpose and scope: configure the whole `.sowa/config.json`; read
      `references/schema.md` and `references/assessment.md` before proposing.
    - Hard rules: inspect the project before recommending; never invent config
      keys or values; never write files before `explicit confirmation`; after
      confirmation write only `.sowa/config.json` (and create `.sowa/` if
      needed); never store secrets in `.sowa/config.json` (use `${VAR}`
      templates and report required environment variables); do not run
      installers, slice lifecycle commands, or edit other project files; keep
      proposed and written JSON pretty-printed with two-space indentation and a
      trailing newline; user-facing report follows the user's language.
    - Workflow:
      1. Assess read-only: locate the project root (git root, nearest `.sowa`
         ancestor, or current directory); read existing `.sowa/config.json` if
         present and run `{{SOWA_CLI}} config validate` on it; inspect
         repository shape, `.gitignore`, compose file candidates and their
         slice-preflight rules (token shape, unsupported keys, `.env` reserved
         keys), tracked status of config and compose files, environment
         variable names, and workflow/SOWA artifacts using the checklist in
         `references/assessment.md`.
      2. Ask only for decisions the project cannot answer (desired compaction
         behavior, whether to enable isolation and sandbox, whether auto-start
         execution is wanted).
      3. Propose: show the exact proposed `.sowa/config.json` JSON, explain
         every non-default choice with rationale, list prerequisites, risks,
         and follow-up manual steps, and ask the user for `explicit
         confirmation`.
      4. On confirmation, create or update `.sowa/config.json`. For an existing
         config, preserve unrelated valid settings and apply the agreed
         changes; for an invalid existing config, diagnose the exact validation
         error and propose the corrected file first.
      5. Run `{{SOWA_CLI}} config validate` from the project and report the
         validation result, the written path, and remaining manual follow-up
         steps. `config validate` checks only the configuration file, not
         slice-start preconditions such as tracked files, compose tokens, or
         the portproxy helper; report those from the assessment separately.
         - If validation fails with `references missing environment variable
           <NAME>` (code `CONFIG_MISSING_ENV`), the config file itself is
           schema-valid: do not rewrite or weaken the sandbox section; keep the
           file and report the missing variable as an external prerequisite,
           asking whether to keep the sandbox enabled or configure the
           environment variable.
         - For any other validation failure after writing, report the exact
           error and do not claim success; fix mechanical mistakes or
           re-propose semantic changes for confirmation.
      6. If the user declines or wants changes, do not write; revise the
         proposal and confirm again.
    - Follow-up reporting: when isolation or sandbox is enabled, list the
      applicable manual steps, including committing `.sowa/config.json` and the
      compose file at HEAD, keeping `.worktrees/` committed in `.gitignore`,
      starting from a clean main working tree, exporting required `${VAR}`
      environment variables, and installing the portproxy helper with
      `{{SOWA_CLI}} portproxy install` when needed (report the command, do not
      run it).
    - References section pointing to `references/schema.md` and
      `references/assessment.md`.
- `skills/sowa-config/references/schema.md`
  - The full `.sowa/config.json` contract: file location and commit guidance,
    top-level keys and strictness, every field with JSON key, type, default,
    constraints, and meaning for all four sections, template tokens `${VAR}`,
    `{ip}`, `{project}` and reserved env keys, cross-field rules
    (`sandbox.enabled` requires `worktree.enabled`; `execution.auto_start`
    requires `compaction.mode: "auto"`; `runtime`/`method` single allowed
    values), defaults, behavior of invalid/missing config in plugin versus
    slice CLI, and a valid minimal and a valid full example.
  - External prerequisites: git repository, committed `.worktrees/` in
    `.gitignore`, clean tree at slice start, worktree copy list, `.sowa/config.json`
    and compose file tracked at HEAD before `slice start`, single self-contained
    compose file inside the repository root with no `extends`/`include`, no
    `LOOPBACK_IP` outside comments, TCP-only exact port tokens
    `${SOWA_HOST_PORT_<port>:?<message>}` with numeric logical ports
    `1..65535`, no reserved `LOOPBACK_IP`/`COMPOSE_PROJECT_NAME`/`SOWA_HOST_PORT_*`
    keys in a `.env` next to the compose file, Windows WSL Podman, portproxy
    helper installation/version at slice start, sandbox env variable
    availability at slice preflight, `config validate` scope (file validity
    only, not slice-start preconditions), config re-read without plugin reload.
  - Must not contain the `{{SOWA_CLI}}` placeholder; where validation is
    mentioned, defer to the command in `SKILL.md`.
- `skills/sowa-config/references/assessment.md`
  - Read-only assessment checklist and decision rules: git repository detection
    and root; existing `.sowa/config.json` validation; `.gitignore` entries;
    compose files and whether published ports use the required exact token
    shape with numeric ports, no `extends`/`include`, no `LOOPBACK_IP` outside
    comments, no UDP tokens, and a `.env` beside compose without reserved keys;
    tracked-at-HEAD status of `.sowa/config.json` and the compose file (for
    example read-only git inspection); which environment variable names
    templates need (inspect `.env.example` or ask, never print secret values);
    sandbox readiness (WSL Podman and portproxy helper reported as required
    prerequisites and follow-ups, not installed by the skill); non-git projects (isolation cannot be enabled;
    compaction/execution still apply); monorepos (one config at the repository
    root); evidence of existing SOWA/Superpowers workflow usage.
  - Recommendation matrix: safe defaults first (`compaction.mode: "manual"`,
    `compaction.method: "host"`, `execution.auto_start: false`, isolation
    disabled); when to recommend `worktree.enabled: true`; when sandbox is
    realistic versus unavailable; `compaction.mode` choices (`manual`, `auto`,
    `off`); `execution.auto_start: true` only with explicit user desire and a
    stated risk that it removes the plan-approval and route-override pause
    after plan-gate compaction; `worktree.copy` only for untracked local files
    required in worktrees.
  - Proposal format: short summary of chosen settings, exact JSON block,
    rationale per non-default setting, prerequisites/risks, follow-up manual
    steps (including commits, `.gitignore`, env vars, portproxy helper when
    applicable), and a question that asks the user for `explicit confirmation`.
  - Validation handling: distinguish schema/validation failures (fix or
    re-propose the file) from `CONFIG_MISSING_ENV` / `references missing
    environment variable <NAME>` (keep the schema-valid config, report the
    missing environment variable as a prerequisite, and ask the user whether to
    keep sandbox enabled or configure the environment).
  - Write protocol: preserve unrelated existing sections, create `.sowa/` only
    when needed, write pretty JSON with final newline, re-run validation, and
    report results.

### 2. Plugin loading and registration (`index.js`)

- Add `DEFAULT_SKILLS_DIR = path.join(__dirname, 'skills')`.
- Export `parseSkillMarkdown(raw, id)`:
  - Parse a flat YAML frontmatter block (`---` lines, `key: value`) and Markdown
    body, accepting CRLF, quoted values, and comments like `parseAgentMarkdown`.
  - Require non-empty frontmatter fields `name` and `description` and non-empty
    body; throw actionable errors naming skill `id` when missing. Return
    `{ id, name, description, content }`.
- Export `loadSkills(skillsDir = DEFAULT_SKILLS_DIR, options = {})`:
  - If the directory is absent, return `[]`.
  - Read immediate subdirectories containing `SKILL.md`, sorted by directory
    name. For each, parse `SKILL.md` with `parseSkillMarkdown`, substitute
    `{{SOWA_CLI}}` in the content with the resolved CLI invocation
    (`resolveCliForLoadOptions(options)`), and return
    `{ id, name, description, path: <absolute path to SKILL.md>, content }`
    suitable as `Skill.Info`. Do not include `autoinvoke` (default
    advertisement applies).
- Export `registerSkills(ctx, skills, { logger = console } = {})`:
  - If `ctx?.skill?.transform` is unavailable, warn
    `[sowa] ctx.skill.transform is unavailable; skipping skill registration`
    and return `{ registered: [] }`.
  - Call `await ctx.skill.transform((draft) => { ... })`; for each skill in
    order, isolate failures in a try/catch so one rejected skill does not block
    others. Inspect the draft API explicitly before each call:
    - if `typeof draft.get === 'function'` and `typeof draft.update === 'function'`
      and `draft.get(skill.id)` returns an entry, call
      `draft.update(skill.id, (target) => Object.assign(target, skill))`;
    - otherwise, if `typeof draft.add === 'function'`, call `draft.add(skill)`;
    - otherwise, if `typeof draft.update === 'function'`, call
      `draft.update(skill.id, (target) => Object.assign(target, skill))`;
    - otherwise warn `[sowa] skill draft API unsupported; skipped "<id>"` and
      continue without registering that skill.
    Log `[sowa] skill "<id>" rejected by host, skipping:` on failure and push
    registered ids only on success.
  - Return `{ registered, dispose? }` where `dispose` is derived from the
    transform result using the same function/object-with-`dispose` handling as
    `registerSliceTools`. Transform rejection propagates to the caller.
- Integrate into `setup(ctx, options)`:
  - Add `skillsDir = options.skillsDir ?? DEFAULT_SKILLS_DIR`.
  - After agent registration, inside an isolated `try/catch`, call
    `loadSkills(skillsDir, { sowaRoot })` and `registerSkills(ctx, skills,
    { logger })`; on error log `[sowa] skill registration failed:` and continue
    registering tools and hooks.
  - Keep the returned registration and dispose it in the setup cleanup
    function with an error boundary that handles both synchronous throws and a
    rejected dispose Promise (`try { const result = registration.dispose(); if
    (result && typeof result.then === 'function') result.catch(log) } catch ...`
    or equivalent), logging `[sowa] skill registration cleanup failed:` without
    producing an unhandled rejection and without blocking other cleanup.
  - Preserve the V1-shaped context early return before any registration.
- No changes to agent parsing/registration, slice tools, or compaction tools.

### 3. CLI `config validate` (`scripts/slice.mjs`)

- Add usage line:
  `node scripts/slice.mjs config validate`.
- Add dispatch group `config`:
  - missing action -> `UsageError('Missing config action.')`;
  - action `validate` -> `runConfigAction('validate', rest, context)`;
  - other action -> `UsageError('Unknown config action "<action>".')`.
- `runConfigAction('validate', rest, context)`:
  - Parse `rest` with `parseOptions(rest, {}, 'config validate')` so any option
    or positional argument produces a usage error (exit `2`) and the updated
    usage text.
  - Resolve the project root with `resolveRepositoryRoot(context.cwd)`.
    Compute `configPath = path.join(root, '.sowa', 'config.json')`.
  - Validate with a single `loadConfig(root, { env: context.env })` call from
    `scripts/slice/config.mjs`, which delegates to `loadSowaConfig` from
    `scripts/config.mjs` for full schema validation, checks `sandbox.env`
    `${VAR}` availability only when the sandbox is enabled (raising the
    existing `CONFIG_MISSING_ENV` error otherwise), and returns `filePresent`.
  - If `filePresent !== true`, throw a `SliceError` with code
    `CONFIG_NOT_FOUND` and message
    `No SOWA configuration file found at ${configPath}`.
  - On success print `SOWA configuration is valid: ${configPath}\n` to
    `writeOut` and return `0`.
  - The command is read-only: it creates no files, writes no state, and runs no
    slice lifecycle or portproxy operation. It validates only the config file
    (schema, cross-field rules, and sandbox `${VAR}` availability); it does not
    check git tracking, `.gitignore`, clean-tree state, compose file existence
    or tokens, `.env` reserved keys, or portproxy helper status.
- Invalid JSON, schema violations, unknown keys, cross-field errors, and
  missing sandbox environment variables exit with code `1` and the existing
  validator/loader message on stderr (through the generic CLI error path);
  `loadConfig` maps `SowaConfigError` failures to `SliceError` preserving the
  message and code.

### 4. Contract guard, tests, and documentation

- `scripts/check-contracts.mjs`:
  - Import `parseSkillMarkdown` from `../index.js` (no cycle: it is already
    imported for `parseAgentMarkdown`).
  - Add `EXPECTED_SKILLS = ['sowa-config']` and validate `skills/`:
    - exact skill directory set derived from directories containing
      `SKILL.md`; report missing expected skills and unexpected skills;
    - each `SKILL.md` exists, passes hygiene patterns, parses with
      `parseSkillMarkdown` (valid `name`, `description`, non-empty body), and
      contains required tokens: `{{SOWA_CLI}}`, `config validate`,
      `.sowa/config.json`, `references/schema.md`,
      `references/assessment.md`, `explicit confirmation`, and
      `references missing environment variable`;
    - referenced files (`references/schema.md`, `references/assessment.md`)
      exist under the skill directory;
    - all Markdown files under `skills/` are checked for hygiene patterns, and
      files under `skills/*/references/` must not contain `{{SOWA_CLI}}`;
  - Update the success line to include the skill count, for example
    `sowa check-contracts: ok (6 agents, 1 skill, workflow.md)`.
- Update contract test fixtures in `tests/slice/contracts.test.mjs` and
  `tests/compaction/contracts.test.mjs` to copy the repository `skills/` tree
  into fixture roots (alongside `agents/` and `rules/`).
- Add skill tests (for example `tests/skills/plugin-skill.test.mjs`):
  - `parseSkillMarkdown` valid CRLF/quoted/comment frontmatter, missing
    frontmatter/name/description/body errors.
  - `loadSkills` returns the `sowa-config` skill with absolute existing
    `SKILL.md` path, non-empty description, no unresolved `{{SOWA_CLI}}` in
    content, substituted CLI path, and referenced files present; missing
    skills directory returns `[]`.
  - `registerSkills` adds skills through a mock `ctx.skill.transform`, updates
    an existing skill via `get`/`update`, falls back to `add` when `get` is
    absent, falls back to `update` when neither `get` nor `add` is present,
    warns and skips when the draft API supports none of them, isolates a
    rejected skill without blocking others, warns and returns empty without
    `ctx.skill.transform`, propagates transform rejection, and exposes
    disposal from transform result.
  - `setup` registers the skill alongside agents/tools/hooks when
    `ctx.skill.transform` is available, isolates skill registration failure and
    still registers agents/tools/hooks, and calls skill registration disposal on
    plugin cleanup; both a synchronous dispose throw and a rejected async
    dispose log `[sowa] skill registration cleanup failed:` without breaking
    cleanup.
- Update `tests/compaction/plugin.test.mjs`:
  - Add a mock `ctx.skill.transform` (for example collecting registered skills)
    to `createHarness`, controlled by an option similar to `noTool`/`noEvent`,
    so existing setup warning-count assertions such as `warnings.length === 0`
    remain valid after skill registration is added to `setup`.
  - Keep explicit coverage for a context without `ctx.skill.transform` in the
    skill registration tests.
- Add skill contract tests (for example `tests/skills/contracts.test.mjs`):
  `checkContracts` reports missing skill, unexpected skill, missing
  name/description/body, missing required tokens, missing reference file,
  forbidden text pattern, and `{{SOWA_CLI}}` inside a reference file; the
  repository itself passes.
- Add CLI tests (in `tests/slice/cli.test.mjs` or a dedicated config CLI test
  file):
  - valid config exits `0` with the valid path line;
  - missing config exits `1` naming the path;
  - invalid JSON, unknown key, wrong type, `sandbox.enabled` without
    `worktree.enabled`, and `auto_start` without `compaction.mode: "auto"` exit
    `1` with the validator message;
  - sandbox enabled with missing `${VAR}` environment variable exits `1` and
    names the variable; sandbox disabled with the same template exits `0`;
  - nested working directory resolves via git root or nearest `.sowa/config.json`
    ancestor and validates the root config;
  - sandbox enabled with valid schema and available env variables but no
    compose file still exits `0`, proving `config validate` checks only the
    config file and not slice-start preconditions;
  - unexpected option or argument exits `2` and prints usage containing
    `config validate`;
  - the command does not create or modify files.
- Update `README.md`:
  - Document the plugin-registered `sowa-config` skill: it covers the whole
    `.sowa/config.json`, assesses the project, proposes a configuration,
    requires explicit user confirmation, writes or updates the file, and
    validates it with `config validate`; mention supporting references and that
    hosts without `ctx.skill.transform` log a warning and skip skill
    registration.
  - Add `config validate` to the CLI command list with a one-line description
    of what it validates and that it is read-only.
  - Preserve existing README contract tokens used by tests and state that live
    host skill registration/discovery remains manual verification.

## Failure Handling Summary

| Situation | Behavior |
|---|---|
| Host lacks `ctx.skill.transform` | Setup warns `[sowa] ctx.skill.transform is unavailable; skipping skill registration`; agents, tools, and hooks register normally; no skill available. |
| `ctx.skill.transform` rejects | Setup logs `[sowa] skill registration failed:` and continues with other registrations. |
| Single skill rejected by draft | Error logged with skill id; other skills continue; `registered` excludes the failed id. |
| Skill id already exists in editor | Existing entry is updated with the loaded skill fields when `get`/`update` exist; otherwise `add` is used; a draft supporting only `update` uses `update`; a draft supporting none of `get`/`add`/`update` warns `[sowa] skill draft API unsupported; skipped "<id>"` and skips the skill. |
| Cleanup disposal fails synchronously or rejects asynchronously | Logged as `[sowa] skill registration cleanup failed:`; no unhandled rejection; cleanup continues. |
| Skill content still contains `{{SOWA_CLI}}` | Impossible through `loadSkills` because substitution runs before registration; covered by unit test. |
| `config validate` with missing file | Exit `1`; `SliceError` code `CONFIG_NOT_FOUND`; stderr names the missing `<root>/.sowa/config.json` path; no defaults-only success. |
| `config validate` with invalid JSON/schema/unknown key/type/cross-field error | Exit `1`; stderr contains the existing validator error message. |
| `config validate` with sandbox enabled and missing `${VAR}` environment variable | Exit `1`; stderr contains the existing `CONFIG_MISSING_ENV` message naming key and variable; the skill keeps the schema-valid config, does not rewrite or weaken sandbox settings, reports the variable as an external prerequisite, and asks whether to keep sandbox enabled or configure the environment. |
| `config validate` with sandbox disabled and missing env var | Valid: exit `0`; environment check is skipped, matching slice preflight. |
| `config validate` with valid config but missing/uncommitted compose file, missing portproxy helper, or untracked config | Exit `0`; `config validate` checks only the config file; the skill reports these slice-start prerequisites as follow-up manual steps. |
| `config validate` with unknown option/argument or unknown config action | Exit `2`; stderr shows the usage text including `config validate`. |
| User declines the skill proposal | No file written; agent revises only after further user input. |
| Validation fails after the skill writes the file | Agent reports the exact error and does not claim success; fixes mechanical mistakes or re-proposes semantic changes for confirmation. |
| Existing invalid `.sowa/config.json` | Skill runs validation, reports the exact error, proposes the corrected full file, and writes only after confirmation. |

## Acceptance Criteria

1. `skills/sowa-config/SKILL.md`, `skills/sowa-config/references/schema.md`, and
   `skills/sowa-config/references/assessment.md` exist; `SKILL.md` has valid
   frontmatter with `name` and trigger-oriented `description` and instructs the
   agent to cover the whole `.sowa/config.json`, assess the project (including
   slice-start prerequisites: tracked config and compose, `.gitignore`, clean
   tree, compose token/unsupported-key/`.env` rules, env vars, portproxy
   helper), propose a configuration with rationale and prerequisites, require
   `explicit confirmation`, write or update only `.sowa/config.json`, validate
   with `{{SOWA_CLI}} config validate`, distinguish `references missing
   environment variable` errors from schema errors without rewriting a valid
   sandbox config, and report results and follow-ups; references cover the
   complete schema, cross-field rules, external prerequisites, assessment
   checklist, recommendation rules, proposal format, validation handling, and
   write protocol; no reference file contains `{{SOWA_CLI}}`.
2. `index.js` exports `parseSkillMarkdown`, `loadSkills`, and `registerSkills`;
   `setup` loads and registers `sowa-config` through `ctx.skill.transform`
   with required `Skill.Info` fields (`id`, `name`, `description`, absolute
   `path` to `SKILL.md`, substituted `content`), warns and skips when the skill
   API is unavailable, isolates transform and per-skill failures, implements
   the `get`/`update`/`add`/`update`/warn fallback order for draft APIs, disposes
   the registration on cleanup handling both synchronous throws and rejected
   promises, and preserves V1-context early return and existing
   agent/tool/hook behavior; existing compaction plugin test harness is updated
   so its warning-count assertions remain valid.
3. `node scripts/slice.mjs config validate` resolves the project root through
   the shared root resolver, validates existence and schema with a single
   `loadConfig` call (which delegates to `scripts/config.mjs` and checks sandbox
   template environment availability), is read-only, prints a clear valid line,
   returns exit codes `0`/`1`/`2` consistently with the CLI, uses
   `CONFIG_NOT_FOUND` for a missing file, does not check slice-start
   prerequisites, and its usage text lists the command.
4. `scripts/check-contracts.mjs` validates the exact skill set, skill
   frontmatter/body, required instruction tokens (`{{SOWA_CLI}}`,
   `config validate`, `.sowa/config.json`, `references/schema.md`,
   `references/assessment.md`, `explicit confirmation`, `references missing
   environment variable`), required reference files, all skill Markdown
   hygiene, and absence of `{{SOWA_CLI}}` in references; reports actionable
   errors; success output includes the skill count; contract test fixtures
   include the skills tree.
5. Unit tests cover skill parsing/loading/registration/setup integration,
   draft API fallbacks and unsupported draft warnings, registration failure
   isolation, synchronous and asynchronous disposal errors, CLI validation
   success and failure cases including configuration-scope vs slice-start
   preconditions, root resolution, usage errors, and contract guard errors;
   existing compaction plugin tests pass with updated harness; `npm run check`
   and `npm test` pass.
6. `README.md` documents the `sowa-config` skill and `config validate` command;
   no changes to `rules/workflow.md`, `agents/`, the config schema/validator
   semantics, `.sowa/config.json` of SOWA, `AGENTS.md`, or `package.json`; code
   comments do not cite documentation, specs, or plans.
7. Manual live-host smoke (outside automated tests, expected `Not verified`):
   on the running OpenCode V2 host the plugin registers `sowa-config`, the
   skill is advertised, loading it returns the body with the substituted CLI
   command, and its references are readable; live host behavior is verified
   manually only.
