# SOWA Init Command Design

## Context and Intent

The SOWA plugin registers the `sowa-config` skill through `ctx.skill.transform`
from `skills/sowa-config/SKILL.md`. That skill assesses a consumer project
read-only, asks the user only for decisions the project cannot answer, proposes
the complete `.sowa/config.json` with rationale and prerequisites, waits for
`explicit confirmation`, then writes and validates the file. Today the user
must know to ask the agent to configure SOWA or mention the skill manually;
there is no slash-command entry point.

OpenCode V2 exposes `ctx.command.transform(callback)` for server plugins. A
command draft accepts `editor.add({ name, description, execute })`, where
`execute` receives `{ sessionID, prompt, delivery }` and can submit a prompt
through `ctx.session.prompt(...)`. `PromptInput` supports a `skills` array of
`{ id }` skill attachments, so a command can deterministically attach the
`sowa-config` skill to the prompt it submits instead of relying on the model to
choose the `skill` tool from text alone.

The owner wants a strictly argument-less `/sowa-init` slash command registered
by the plugin. Running it starts the `sowa-config` skill workflow in the
current session so the agent helps configure SOWA by analyzing the project and
asking the user the necessary questions. This is a single isolated slice of
SOWA; stage framing is not applicable (no multi-slice stage). Spec and plan
documents remain untracked under `docs/`; task commits include only the files
listed in each task. The SOWA repository's own `.sowa/config.json` is not
modified (`worktree.enabled: false`, `sandbox.enabled: false`, compaction
`auto`, `execution.auto_start: true`).

## Goals

- Register one OpenCode slash command `sowa-init` from the SOWA plugin via
  `ctx.command.transform` with a clear description and a fixed prompt that
  directs the agent to follow the `sowa-config` skill workflow.
- Attach the `sowa-config` skill deterministically through the submitted
  prompt's `skills` array while preserving other invocation fields and never
  duplicating an existing `sowa-config` attachment.
- Keep the command strictly argument-less: the command's own text is the fixed
  prompt; any invocation argument text in `prompt.text` is ignored and never
  concatenated or processed.
- Register the command only when the plugin successfully registered the
  `sowa-config` skill in the same setup pass; degrade with warnings when
  `ctx.command.transform` or `ctx.session.prompt` is unavailable, isolate
  registration failures, and dispose the registration during setup cleanup.
- Cover parsing-independent command behavior, setup integration, degradation,
  cleanup, and README documentation with unit tests; keep existing agents,
  skills, tools, hooks, config schema, CLI, and compaction behavior unchanged.
- Leave live OpenCode V2 host command discovery, slash invocation, skill
  attachment resolution, and prompt admission as manual verification
  (`Not verified` in automated tests).

## Non-Goals

- Passing, parsing, templating, or forwarding invocation arguments
  (`$ARGUMENTS`, `prompt.text`) or command options.
- Inlining or duplicating the `sowa-config` skill body or references into
  `index.js`; `skills/sowa-config/SKILL.md` remains the single source of the
  configuration workflow.
- Auto-writing `.sowa/config.json`, non-interactive configuration, or changing
  the skill's assessment, confirmation, validation, or write protocol.
- Changing the `.sowa/config.json` schema, defaults, validator, slice CLI,
  lifecycle tools, workflow bootstrap, agents, session hooks, or compaction
  controller.
- Registering extra command aliases (for example `/sowa-config`), markdown
  command files in consumer projects, or `commands` entries in consumer
  `opencode.jsonc` files.
- Re-gating or unregistering the command after setup when skills are removed
  or redefined by `ctx.skill.reload()`; registration is a setup-time snapshot
  tied to the successful `sowa-config` skill registration in the same setup
  pass (documented in README and the failure table).
- Blocking `/sowa-init` in child or subagent sessions; the command is
  intentionally allowed in any current session (unlike `sowa_compact`, it does
  not schedule compaction or start workflow orchestration).
- Adding a plugin tool, subagent, or host skill-simulating mechanism; skill
  loading and permissions remain owned by the OpenCode V2 host.
- Automated live-host tests: unit tests mock `ctx.command.transform`,
  `ctx.session.prompt`, and `ctx.skill.transform`.

## Constraints and Verified Facts

- SOWA is pure ESM JavaScript with zero runtime dependencies, Node.js `>=20`,
  `node:test`, and permanent checks `npm run check` (`scripts/check-contracts.mjs`)
  and `npm test` from `AGENTS.md`. New and modified files are UTF-8 without BOM,
  LF, final newline. Code comments must not cite documentation, specs, plans, or
  checklists.
- OpenCode V2 plugin command API facts (server plugin and command docs, OpenAPI
  schema):
  - `ctx.command.transform(callback)` runs a synchronous editor transform and
    returns a `Registration` (`Promise<Registration>`); `dispose()` returns a
    Promise.
  - `CommandEditor` exposes `add(definition)` only. `CommandDefinition` is
    `{ name: string, description?: string, execute(input): Promise<void> }`.
  - `CommandInvocation` is `{ sessionID: string, prompt: PromptInput.Prompt,
    delivery: "steer" | "queue" }`; `prompt` carries `text`, `files`, `agents`,
    and `skills` (`metadata`, `delivery`, and `resume` are `SessionPromptInput`
    fields, not invocation prompt fields).
  - `SessionPromptInput` accepts `sessionID` plus `PromptInput` fields: `text`
    (required), `files`, `agents`, `skills` (`PromptInput.SkillAttachment`
    requires `id` only; `mention` optional), `metadata`, `delivery`, `resume`.
  - `Skill.Info` for the SOWA skill has id `sowa-config` (directory-derived),
    display name `SOWA Configuration`, description, absolute `path`, and
    substituted `content`; the plugin's `registerSkills` returns
    `{ registered: string[], dispose? }`.
- Current `index.js` setup order: register agents, load/register skills and
  start the skills watcher, register slice tools, create the compaction
  controller, register the compaction tool, start compaction event
  subscription, register session hooks (`context`, `compaction`, `generate`,
  `prompt`), and return a cleanup function. Each registration step is wrapped
  in `try/catch` with `[sowa] ...` logging so one failure does not break other
  registrations. Transform-based registrations normalize the result into an
  optional `dispose` function (function result or object with `dispose`).
- The `sowa-config` skill content and references already define the complete
  interactive workflow; nothing in `skills/` needs to change.
- Existing test harness facts:
  - `tests/compaction/plugin.test.mjs` `createHarness` mocks `ctx.agent`,
    `ctx.tool`, `ctx.skill`, `ctx.event`, and `ctx.session` (including
    `session.prompt`), but not `ctx.command`; several tests assert
    `h.warnings` is `[]` after setup and operation, so the harness must add a
    command transform mock to keep those assertions valid.
  - `tests/plugin.test.mjs`, `tests/skills/plugin-skill.test.mjs`,
    `tests/subagents/plugin.test.mjs`, and `tests/slice/plugin-slice.test.mjs`
    build setup contexts without `ctx.command`; their existing assertions do
    not require the command API, but new warnings must not change their
    `errors` assertions or unrelated warning filters.
  - `tests/slice/config-cli.test.mjs` and `tests/skills/contracts.test.mjs`
    read `README.md` and assert documented tokens; new README text must keep
    existing tokens intact.
- `.sowa/config.json` in the SOWA repository has worktree and sandbox
  disabled; task commits happen directly on main after each `task-verifier PASS`.
- Local environment facts for live-host verification: the available local CLI
  binaries report OpenCode V1 versions (for example `opencode --version`
  `1.17.11` and the CLI executable `1.14.33`); a running OpenCode V2 host is
  not confirmed in this environment. The live-host manual smoke is therefore
  expected to be reported as `Not verified` in the plan's Verification Plan
  unless a V2 host is available.

## Approaches Considered

- **Command trigger mechanics:** deterministic skill attachment via
  `PromptInput.skills: [{ id: 'sowa-config' }]` plus a fixed prompt naming the
  skill chosen; a text-only prompt asking the model to call the `skill` tool
  was rejected because activation would depend on model tool selection, and
  inlining the skill body into the command was rejected because it duplicates
  the skill and breaks reference-base resolution.
- **Command registration surface:** plugin `ctx.command.transform` chosen; a
  shipped `.opencode/commands/sowa-init.md` or consumer `opencode.jsonc`
  `commands` entry was rejected because SOWA is installed as a plugin and must
  not write or require per-project command configuration.
- **Argument handling:** strictly argument-less command chosen by the owner;
  pass-through of trailing user text was rejected. The fixed prompt is always
  submitted and invocation argument text is ignored.
- **Registration gating:** only register when the plugin registered the
  `sowa-config` skill in the same setup pass, because submitting a prompt with
  an unknown skill attachment would fail at invocation; a command that warns
  or degrades independently of the skill was rejected as an unusable entry
  point. The gate is a setup-time snapshot: later `ctx.skill.reload()` events
  (skill removal or redefinition) do not unregister or re-gate the command;
  this limitation is documented and host skill resolution remains authoritative
  at invocation time. (Architect call.)
- **Code placement:** export `registerInitCommand` (plus command name and skill
  id constants) from `index.js` alongside existing registration helpers; a
  separate module was rejected as unnecessary for one small registration and
  inconsistent with `registerSkills`, `registerSliceTools`, and
  `registerCompactionTool`.

## Design

### 1. Command constants and `registerInitCommand` (`index.js`)

- Export `SOWA_INIT_COMMAND_NAME = 'sowa-init'`, `SOWA_INIT_SKILL_ID =
  'sowa-config'`, and the fixed prompt string (for example
  `SOWA_INIT_PROMPT = "Help configure SOWA in this project by following the sowa-config skill workflow."`).
- Export `registerInitCommand(ctx, options = {})` returning
  `{ registered: boolean, dispose? }`:
  - If `ctx?.command?.transform` is not a function, warn
    `[sowa] ctx.command.transform is unavailable; skipping sowa-init command registration`
    and return `{ registered: false }`.
  - If `typeof ctx?.session?.prompt !== 'function'`, warn
    `[sowa] ctx.session.prompt is unavailable; skipping sowa-init command registration`
    and return `{ registered: false }`.
  - Build the command definition `{ name: 'sowa-init', description:
    '<non-empty description mentioning configuring SOWA with sowa-config>',
    execute }`.
  - Call `await ctx.command.transform((draft) => { ... })`; inside the
    transform:
    - If `!draft || typeof draft.add !== 'function'`, warn
      `[sowa] command draft API unsupported; skipped "sowa-init"` and return.
    - Otherwise call `draft.add(definition)` in a try/catch; on success set
      `registered = true`; on rejection log
      `[sowa] command "sowa-init" rejected by host, skipping:` and leave
      `registered` false.
  - Transform rejection propagates to the caller (setup isolates it).
  - Normalize the transform result into `dispose` using the same
    function-or-object-with-`dispose` convention as
    `registerSliceTools`/`registerCompactionTool`.
- Command `execute(input)` behavior:
  - Validate input: require a non-empty string `input.sessionID`; throw an
    actionable `Error` naming `sowa-init` when missing. Treat non-object input
    as missing. Read `prompt = isPlainObject(input?.prompt) ? input.prompt : {}`.
  - Re-check at execution time that `ctx.session.prompt` is a function; throw
    an actionable `Error` naming `sowa-init` when unavailable.
  - Determine `mergedSkills` without mutating `prompt.skills`:
    - When `Array.isArray(prompt.skills)`, copy the array (`[...prompt.skills]`)
      preserving every entry as-is. Detect an existing attachment with
      `entry !== null && typeof entry === 'object' && entry.id === 'sowa-config'`
      so `null`, primitives, or malformed entries never throw and are not
      filtered. Append `{ id: 'sowa-config' }` only when no existing entry
      matches; an existing matching entry (including its `mention`) is kept
      unchanged and no duplicate is added.
    - When `prompt.skills` is absent or not an array, use
      `[{ id: 'sowa-config' }]`.
  - Construct the submitted prompt exactly as `{ ...prompt, sessionID, text:
    SOWA_INIT_PROMPT, skills: mergedSkills }`, then assign
    `submittedPrompt.delivery = input.delivery` only when `input.delivery !==
    undefined` (do not create a `delivery: undefined` key and do not read
    `prompt.delivery` as a fallback; invocation `prompt` is not expected to
    carry `delivery`). `text` is always the fixed `SOWA_INIT_PROMPT`,
    overwriting any invocation `prompt.text` arguments so the command is
    strictly argument-less. Other actual invocation prompt fields (`files`,
    `agents`, `skills`) are preserved by the spread.
  - Call `await ctx.session.prompt(submittedPrompt)` exactly once and return
    nothing; rejections propagate to the host command executor unchanged.
  - The command performs no child/subagent session rejection check; invoking
    it in any current session is allowed by design. (Architect call.)

### 2. Plugin setup integration (`index.js`)

- After the skill registration block populates `skillRegistration`, register
  the init command before slice tool registration:
  - If `Array.isArray(skillRegistration.registered)` and it includes
    `sowa-config`, call `registerInitCommand(ctx, { logger })` inside a
    try/catch; on error log
    `[sowa] sowa-init command registration failed:` and continue.
  - Otherwise log a `[sowa]` warning that the `sowa-config` skill is
    unavailable and the `sowa-init` command registration is skipped, and do not
    call `registerInitCommand`.
- The gate is evaluated once during setup and is a setup-time snapshot: later
  `ctx.skill.reload()` results (for example removing or redefining
  `sowa-config`) do not unregister or re-gate the command. This is documented
  behavior, not a future reaction path.
- Keep the registration handle and dispose it in the setup cleanup function in
  a dedicated try/catch that logs
  `[sowa] sowa-init command registration cleanup failed:`; handle both a
  synchronous throw and a rejected Promise without unhandled rejections, then
  continue remaining cleanup.
- Preserve the V1-shaped context early return and all existing registration
  order, error boundaries, and warning/cleanup behavior.

### 3. Tests and documentation

- Add unit and setup tests (for example `tests/commands/init-command.test.mjs`):
  - `registerInitCommand` registers exactly one command named `sowa-init`
    through `ctx.command.transform`/`draft.add` with non-empty description and
    callable `execute`; exposes disposal from function and object transform
    results.
  - Warnings and `{ registered: false }` when `ctx.command.transform` is
    unavailable, `ctx.session.prompt` is unavailable, or `draft.add` is
    missing/unsupported; per-add rejection logs an error and leaves
    `registered` false; transform rejection propagates.
  - `execute` submits one `ctx.session.prompt` call with `sessionID`, fixed
    prompt text, `skills` containing `{ id: 'sowa-config' }`, preserved
    existing skills without duplication, preserved actual invocation prompt
    fields (`files`, `agents`), and `delivery` taken from `input.delivery` only
    when defined (absent otherwise); ignores non-empty invocation `prompt.text`
    arguments; handles malformed skill entries (`skills` not an array,
    `[null, 'raw', { id: 'sowa-config', mention }]`) without throwing,
    filtering, duplicating, or mutating the input array; throws on missing
    `sessionID` or missing `session.prompt` at execution time; propagates
    `session.prompt` rejection.
  - Setup registers `sowa-init` when the repository `sowa-config` skill is
    registered and its `execute` forwards a prompt; skips with a warning when
    the skill API is unavailable, the skills directory has no `sowa-config`
    skill, or skill registration failed; isolates a command registration
    rejection and still registers slice tools, `sowa_compact`, and hooks; skips
    with a warning when `ctx.command.transform` is unavailable and separately
    when `ctx.session.prompt` is unavailable during setup; cleanup disposes the
    command registration and logs synchronous and asynchronous disposal errors
    without unhandled rejections or breaking other cleanup.
  - README documents `/sowa-init`, its argument-less fixed prompt behavior,
    skill attachment, registration gating/degradation, the setup-time snapshot
    caveat for later skill reloads, and the manual live-host verification
    caveat.
- Update `tests/compaction/plugin.test.mjs` `createHarness` to provide a mock
  `ctx.command.transform` (collecting command names/definitions, with an opt-out
  option if useful) so existing `warnings` assertions stay valid; add coverage
  that setup registers `sowa-init` through the harness. Existing setup contexts
  without `ctx.command` or `ctx.session.prompt` (in `tests/plugin.test.mjs`,
  `tests/skills/plugin-skill.test.mjs`, `tests/subagents/plugin.test.mjs`, and
  `tests/slice/plugin-slice.test.mjs`) will emit the new skip warning; keep
  their existing assertions valid (verified during planning) without pretending
  only the compaction harness needs attention.
- Update `README.md`:
  - In the `sowa-config` skill section, document the plugin-registered
    `/sowa-init` slash command: no arguments, submits a fixed prompt with the
    `sowa-config` skill attached so the agent follows the skill's assessment,
    question, proposal, confirmation, write, and validation workflow.
  - State that the command registers only when the skill registers (a
    setup-time snapshot; later `ctx.skill.reload()` removes or redefines the
    skill without unregistering the command), is allowed in any current
    session, warns and skips without breaking setup when the command or prompt
    API is unavailable, and that live host command discovery/invocation/skill
    attachment remains manual verification (`Not verified`).
- Do not change `skills/`, `agents/`, `rules/workflow.md`,
  `scripts/check-contracts.mjs`, CLI, config schema/validator, `.sowa/config.json`,
  `package.json`, or `AGENTS.md`.

## Failure Handling Summary

| Situation | Behavior |
|---|---|
| Host lacks `ctx.command.transform` | Warn `[sowa] ctx.command.transform is unavailable; skipping sowa-init command registration`; setup continues; no command registered. |
| Host lacks `ctx.session.prompt` during setup | Warn `[sowa] ctx.session.prompt is unavailable; skipping sowa-init command registration`; setup continues; no command registered. |
| `sowa-config` skill not registered | Warn that the `sowa-config` skill is unavailable and `sowa-init` command registration is skipped; setup continues. |
| Command transform rejects | Setup logs `[sowa] sowa-init command registration failed:` and continues; other registrations unaffected. |
| Draft lacks `add` | Warn `[sowa] command draft API unsupported; skipped "sowa-init"`; `registered` false. |
| Draft `add` throws | Error logged `[sowa] command "sowa-init" rejected by host, skipping:`; `registered` false; setup continues. |
| `/sowa-init` invoked with trailing argument text | Invocation `prompt.text` is ignored; fixed prompt text is submitted. |
| Existing `prompt.skills` already contains `sowa-config` | Existing attachment (including `mention`) is preserved; no duplicate `sowa-config` entry is added. |
| `prompt.skills` is not an array or contains `null`/primitive entries | Non-array uses `[{ id: 'sowa-config' }]`; array entries are copied as-is without throwing/filtering/mutating, duplicate check is type-safe. |
| `sowa-config` removed or redefined via `ctx.skill.reload()` after setup | Command remains registered (setup-time snapshot); the host skill registry governs later invocation, no re-gating occurs. |
| `/sowa-init` invoked in a child/subagent session | Allowed by design; no child-session rejection check. |
| Missing `sessionID` or execution-time missing `ctx.session.prompt` | Actionable error naming `sowa-init` is thrown to the host. |
| `ctx.session.prompt` rejects | Rejection propagates to the host command execution error; no silent success. |
| Cleanup disposal throws synchronously or rejects asynchronously | Logged `[sowa] sowa-init command registration cleanup failed:`; no unhandled rejection; remaining cleanup proceeds. |
| Live host command list, slash invocation, skill attachment/loading, and prompt admission | Manual verification only; reported `Not verified` in automated tests. |

## Acceptance Criteria

1. `index.js` exports `SOWA_INIT_COMMAND_NAME` (`sowa-init`),
   `SOWA_INIT_SKILL_ID` (`sowa-config`), the fixed prompt constant, and
   `registerInitCommand`; the command registers through
   `ctx.command.transform` with `{ name: 'sowa-init', description, execute }`
   and returns `{ registered, dispose? }` with normalized disposal.
2. `execute` validates `sessionID` and `ctx.session.prompt`, submits exactly
   one prompt with fixed argument-less text, attaches `{ id: 'sowa-config' }`
   without duplicating or mutating existing skill entries (handling malformed
   arrays/entries safely), preserves actual invocation prompt fields, sets
   `delivery` only from defined `input.delivery`, ignores invocation argument
   text, allows any session, and propagates prompt rejection.
3. Setup registers `sowa-init` only when the plugin registered `sowa-config`;
   warns and skips on unavailable skill/command/prompt capabilities (including
   a setup test for unavailable `ctx.session.prompt`) or failed skill
   registration; isolates command transform/add failures; treats registration
   as a documented setup-time snapshot; disposes the command registration on
   cleanup handling sync and async errors without unhandled rejections; all
   existing setup behavior remains intact.
4. Unit and setup tests cover command registration, execution payload,
   strict argument-less behavior, skill dedupe/malformed inputs, degradation
   warnings for both missing command and prompt APIs, failure isolation,
   cleanup, README documentation, and the updated compaction test harness;
   `npm run check` and `npm test` pass.
5. `README.md` documents `/sowa-init`, its fixed prompt and skill attachment,
   registration gating/degradation, the setup-time snapshot caveat, and the
   manual live-host caveat; no changes to `skills/`, `agents/`,
   `rules/workflow.md`, `.sowa/config.json`, config schema/validator, CLI,
   tools, `package.json`, or `AGENTS.md`; code comments do not cite
   documentation, specs, or plans.
6. Manual live-host smoke (outside automated tests, expected `Not verified` in
   this environment because no OpenCode V2 host is confirmed): on the running
   OpenCode V2 host `/sowa-init` is listed, invoking it submits the fixed
   prompt with the `sowa-config` skill attached, and the agent follows the
   skill workflow by assessing the project and asking the user questions; live
   host behavior is verified manually only.
