# 🦉 SOWA

**SOWA (Superpowers OpenCode Workflow Agents)** — strict delivery gates and
independent verification for **OpenCode V2** on top of
[Superpowers](https://github.com/obra/superpowers).

Pure ESM JavaScript with zero runtime dependencies.

## What It Adds

| Agent | Role | Permissions |
| :--- | :--- | :--- |
| `stage-framer` | Frames a multi-slice stage boundary (seams, one-way doors, slice map) | Read-only + shell (`.env` denied) |
| `stage-framing-reviewer` | Fresh-context review of a saved stage framing document (missing context, ambiguities, stale claims) | Read-only + shell (`.env` denied) |
| `spec-reviewer` | Fresh-eyes architectural review of design specs before planning | Read-only (no shell, `.env` denied) |
| `pipeline-auditor` | Audits permanent **repo-level** checks in `AGENTS.md` (`no changes` / `in-place update` / `initial section`) | Read-only + shell (`.env` denied) |
| `plan-executor` | Executes exactly one task from an approved plan and reports evidence | Edit + shell (no subagents) |
| `task-verifier` | Independently verifies one task against `<task-base-sha>` | Read-only + shell (`.env` denied) |
| `slice-verifier` | Independently verifies the whole slice against `<slice-base>` and seams | Read-only + shell (`.env` denied) |

## Key Design Rule: Clean `AGENTS.md`

SOWA enforces a strict split between permanent and slice-scoped verification:

- **Repo-level (`AGENTS.md` -> `## Checks` / `## Проверки`)** — permanent
  commands, preconditions, and permanent repository exceptions only, updated
  strictly **in-place**.
- **Slice-level (`docs/superpowers/plans/...` -> `## Verification Plan`)** —
  `<slice-base>`, scoped commands, byte-exact diffs, EOL paths, `not applicable`,
  one-off owner exceptions, and expected `Not verified`.

This prevents `AGENTS.md` from growing into an append-only changelog across
slices.

## Installation (OpenCode V2)

Add SOWA to `plugins` in your OpenCode V2 configuration:

```json
{
  "plugins": [
    "superpowers@git+https://github.com/obra/superpowers.git",
    "sowa@git+https://github.com/ramil-zakirov-dev/SOWA.git"
  ]
}
```

For local development, point OpenCode V2 at this repository directory
(containing `index.js`).

> **Note:** SOWA targets **OpenCode V2** (`setup(ctx)` with `ctx.agent.transform`
> and `ctx.session.hook` on `context`, `compaction`, and `generate`). Verify
> live agent registration against your OpenCode V2 host build; unit tests mock
> the V2 host context.

## Configuring a Project with the `sowa-config` Skill

The plugin registers its bundled skills through `ctx.skill.transform`. Hosts
without the skill API log a warning and skip skill registration without
affecting agents, tools, or hooks.

### `sowa-config`

The `sowa-config` skill covers the whole `.sowa/config.json` (worktree isolation,
WSL Podman sandbox, compaction policy, auto-start execution, and subagent shell
timeout policy). It assesses the project read-only against a `full-enablement target`,
classifies gaps into repository-change gaps, external/machine prerequisites,
and objective platform limitations, and proposes an `enablement spec` when
repository changes are required. The skill keeps the sandbox enabled when WSL
Podman, the portproxy helper, or `${VAR}` environment variables are not yet
ready, and reports external machine prerequisites with exact commands without
running installers, elevated `portproxy` commands, or slice lifecycle commands.

When the project has no repository-change gaps (ready path), the skill proposes
the exact target configuration with rationale, prerequisites, risks, and
follow-ups, asks for `explicit confirmation`, then preflights
`.sowa/config.json` for pre-existing git changes, writes it, validates it with
`config validate`, and commits that path path-scoped only after validation.

When repository-change gaps exist (enablement path), the skill proposes the
enablement spec inline with exact file-by-file repository changes, the target
configuration, gap classification, a path-scoped commit plan, external
prerequisites, and acceptance checks. After `explicit confirmation` it persists
the spec at `docs/superpowers/specs/YYYY-MM-DD-sowa-enablement-design.md`,
applies the agreed SOWA-related repository changes (for example `.gitignore`
rules, a supported standard compose file, remediation of rejected
compose-directory `.env` keys, or the enablement spec), writes
`.sowa/config.json`, validates before any commit, and only then commits the
agreed paths path-scoped. SOWA derives compose automatically, so no manual
compose rewriting or removal of allowed `.env` keys is required. A dirty
tracked target path is a blocker reported to the owner; an untracked agreed
target file is inspected and then updated or committed; unrelated dirty files,
`.env`, and other secret-bearing files are never committed. A non-git project
is initialized
with `git init` and a baseline initial commit of existing project files plus
the agreed SOWA files after validation passes (excluding git-ignored and
secret-bearing files), or leaves worktree and sandbox disabled with a recorded
owner decision if the owner declines the baseline commit.

Supporting references are
`skills/sowa-config/references/schema.md` and
`skills/sowa-config/references/assessment.md`. Live OpenCode V2 host skill
registration, advertisement, skill loading, and reference resolution are
verified manually and remain `Not verified` in automated tests; unit tests mock
`ctx.skill.transform`.

### `stage-framing-capture`

The `stage-framing-capture` skill loads when the main agent writes, locks,
updates, or hands off `docs/superpowers/stages/<stage-id>-framing.md` after
milestone brainstorming — the owner confirms or delegates stage decisions,
answers `NEEDS_DECISIONS`, requests a framing fix, or a fresh agent is about to
start S1 from a saved document. It runs a context-loss audit: extracts the
architecture-relevant facts, invariants, decisions, rejected alternatives,
risks and open questions from the conversation, verifies code and baseline
premises against the repository, and maps each item into the framing so a
fresh-context reader can proceed without the chat. When the host supports
read-only subagents, the fresh-context test runs through SOWA's
`stage-framing-reviewer` subagent, which sees only the framing path, baseline
and repository (never the brainstorm history); otherwise the agent performs a
documented self-audit. The workflow rule gates S1 on its verdict.

The skill distinguishes owner-confirmed decisions from owner-delegated
architect calls, keeps `Draft`/`Locked` status honest, records explicit
non-goals and stop rules, marks `Not verified` facts and uncommitted drafts by
their real status, requires owner approval for mid-stage scope changes with a
`Revision Log` entry, and forbids transcript dumps or metadata-only workarounds.
It is self-contained in `skills/stage-framing-capture/SKILL.md`.

### `spec-review-triage`

The `spec-review-triage` skill loads when `spec-reviewer` returns `Blocking`
or `Questions` findings on a design spec after brainstorming (pre-spec
brainstorming stays owner-driven). It assigns round-qualified IDs
(`R<round>/<id>`) and classifies every finding as `already_answered`,
`self_resolvable`, or `owner_blocker`. Technical `Blocking` findings solvable
under the agreed goal, `stage-framing.md`, and verified repository contracts
are updated in place and recorded inside the spec under
`## Auto-Resolved / Architect Calls`; `already_answered` dismissals of
`Blocking` findings are recorded there as well (never labeled
`owner-confirmed`).
Anti-drift rules and the restriction that unverified `Minor`-only edits stay
non-normative are prompt-level contracts, not runtime enforcement.

Every `Blocking` finding closed or dismissed as `self_resolvable` or
`already_answered` (with or without a spec edit) triggers a bounded delta
re-check (`R2`/`R3`, max 2 follow-ups) in the same `spec-reviewer` session
using `Delta Re-check Mode` with factual pointers only (original finding text,
triage class, and cited evidence or changed sections). Reusing the session
keeps it independent of brainstorming history, though not of its own prior
findings or the caller-authored delta. If session continuation is unavailable
or returns an error, the caller falls back to a fresh scoped `spec-reviewer`
invocation and discloses it. When zero `owner_blocker` items remain and the
review loop completes clean, `rules/workflow.md` overrides
`superpowers:brainstorming`'s external `User Review Gate` / written-spec
`<HARD-GATE>` pause and proceeds directly to `pipeline-auditor` and
`writing-plans` without modifying Section 5's `plan_ready` report:
`plan_ready` is the next human pause only when `execution.auto_start: false`;
with `execution.auto_start: true` there is no pause until an `owner_blocker`,
task `Blockers`, verification failure, or post-hoc review. It is
self-contained in `skills/spec-review-triage/SKILL.md`. Live OpenCode V2 skill
loading, subagent session continuation, and real-world triage quality are
verified manually and remain `Not verified` in automated tests.

The plugin also registers an argument-less `/sowa-init` slash command through
`ctx.command.transform`. Invoking it accepts no arguments and submits a fixed prompt
(invocation argument text is ignored) with the `sowa-config` skill
attached, so the agent follows the skill's read-only assessment, gap
classification against the full-enablement target, proposal,
explicit-confirmation, write, validation, and path-scoped commit workflow. The
command registers only when `sowa-config` was registered during the same
plugin setup pass
(setup-time snapshot): a later `ctx.skill.reload()` removal or redefinition does
not unregister or re-gate it. `/sowa-init` is allowed in any current session.
When `ctx.command.transform` or `ctx.session.prompt` is unavailable, the plugin
logs a `[sowa]` warning and skips command registration without breaking agents,
tools, or hooks. Live OpenCode V2 host command discovery, invocation, and skill
attachment are verified manually and remain `Not verified` in automated tests;
unit tests mock `ctx.command.transform`.

## Configuring Agent Models and Reasoning

SOWA agent definitions intentionally contain no `model` field: the repository
owns the role contract (prompt, mode, permissions), while the model and
reasoning variant are deployment-specific and belong in OpenCode configuration.

In OpenCode V2, select a model for an agent under `agents.<agent-id>.model`:

```jsonc
{
  "agents": {
    "pipeline-auditor": { "model": "opencode-go/deepseek-v4.1-flash#low" },
    "task-verifier": { "model": "opencode-go/deepseek-v4.1-flash" },
    "slice-verifier": { "model": "opencode-go/deepseek-v4.1-flash#max" }
  }
}
```

Format: `<providerID>/<modelID>#<variant>`. The variant is the reasoning
setting defined for that model in the provider configuration or catalog (for
example `low`, `medium`, `high`, `max` mapped to `reasoningEffort`). Without
`#variant`, the model's default reasoning settings are used. An agent omitted
from `agents` inherits the parent session's model.

Put this block in the global `~/.config/opencode/opencode.jsonc` (or
`opencode.jsonc` / `.opencode/opencode.jsonc` in a project to override it
locally). The provider and variant must exist in the current environment;
an unknown variant causes a model-resolution error.

## Subagent Shell Timeout Policy

Every SOWA subagent prompt receives a mandatory shell timeout rule at agent
load/registration time (`setup`); raw `agents/*.md` files stay clean and the
rule is appended idempotently at runtime. The policy is configured per
repository in `.sowa/config.json`:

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

Defaults: `max_timeout_ms: 3600000`, `default_timeout_ms: 3600000`,
`rules: []`. The ceiling is fixed at `3600000` ms (one hour) and a project may
only lower `max_timeout_ms`; `default_timeout_ms` defaults to `max_timeout_ms`
and must be between `1` and `max_timeout_ms`. Rules are evaluated in order;
each rule uses `pattern`, optional `flags` containing only unique characters
from `i`, `m`, and `s`, and `timeout_ms` between `1` and `max_timeout_ms`.
Patterns must be non-empty
single-line strings with no control characters or Unicode line separators and
must compile as regular expressions.

Rule semantics enforced by the injected prompt text:

- Every shell command must be invoked directly through the `shell` tool with an
  explicit integer `timeout` in milliseconds: the first matching rule's
  `timeout_ms` for the full command string, or `default_timeout_ms` when no
  rule matches. Omitting `timeout`, passing `0`, using any arbitrary value, or
  exceeding `max_timeout_ms` is forbidden.
- Never invoke shell through Code Mode (`execute`); it has no `timeout`
  parameter and commands can run until they exit.
- `background: true` is allowed only for long-running service or server
  commands, and only with an explicit `timeout` selected by the same rule
  logic. The host stops a background command when its timeout expires.
- Subagents must not wait for or poll a background command; they continue only
  with work that does not depend on its completion.
- If a foreground command reaches its timeout and moves to the background, or a
  background service fails, times out, or stops while the task depends on it,
  the subagent reports a blocker in the agent's existing report section (or
  its final response when no blocker section exists) without inventing a new
  report heading.

The policy is read at plugin `setup`/agent registration, so edits to
`subagents.shell_timeout` apply on the next plugin setup or agent registration.
Compaction and execution policy keep being re-read at each decision point.

`.sowa/config.json` keeps one strict schema across all sections. If any section
is invalid, including `subagents`, plugin setup logs a `[sowa]` warning and
compaction falls back to `manual` with `execution.auto_start: false`, the
shell-timeout rule falls back to the default one-hour policy, and agents still
register. The slice CLI and `config validate` remain fail-closed on invalid
configuration.

This rule is prompt-level guidance, not host-side interception of shell tool
arguments. Live OpenCode V2 host agent prompt rendering/registration and actual
subagent shell timeout behavior are verified manually and remain `Not verified`
in automated tests.

## Slice Isolation (Opt-In)

Slice isolation is opt-in through a committed `.sowa/config.json` at the
repository root. Without that file (or with isolation disabled via
`enabled: false`), SOWA behavior is unchanged and no worktree, WSL, Podman, or
`netsh` command runs; `sowa_plan_accept` still commits the slice spec and plan
markdown path-scoped in the current checkout before the first task.

When enabled:

- **Worktree** — each slice starts in `.worktrees/<slice-id>` on branch
  `feat/<slice-id>`. The main working tree must be clean except for the new
  untracked spec and plan, and `.worktrees/` must be committed in
  `.gitignore`. Execute tasks and verifiers in the worktree; close merges only
  after slice verification passes.
- **WSL Podman sandbox** — Compose files stay standard, and SOWA performs
  automatic compose derivation: it writes a deterministic sibling
  `.sowa-compose.generated.yml` in the slice worktree and manages a local
  exclude entry in shared `<git-common-dir>/info/exclude` so the worktree stays
  clean. The original compose is untouched and remains usable with plain
  `docker compose up`. SOWA allocates unique loopback addresses and host ports
  per slice and always runs `podman compose` with an explicit `-p <project>`
  project name against the derived file. The derived file and exclude entry
  are preserved while the worktree exists and removed when the worktree is
  removed, with reference-counted cleanup of shared exclude entries. At slice
  start and resume-restart, SOWA evaluates the image policy on the
  effective compose (the derived file when present, otherwise the recorded or
  configured compose) before any hook or compose command. A configured `sandbox.pre_start`
  hook runs through WSL `sh -lc` in the slice worktree with the managed compose
  environment; after a successful hook SOWA runs compose `down` (without `-v`,
  preserving volumes) then `up -d` to recreate containers, while without a hook
  only `up -d` runs. `:latest`,
  untagged, and unclassifiable image expressions fail closed with
  `SANDBOX_IMAGE_POLICY_VIOLATION` unless `sandbox.pre_start` or a valid digest
  pin applies, or the owner explicitly opts in with
  `sandbox.allow_mutable_images: true`; other mutable tags emit warnings.
  Derived output preserves `image:` and `build:` lines, and a bare `build:` key
  is not an executed build step.
- **Portproxy helper** — Windows reaches slice addresses through an elevated
  one-time helper install:
  `node scripts/slice.mjs portproxy install` (then `status` or `uninstall`).
  Normal slice work stays unelevated.
- **CLI and plugin tools** — plugin tools cover `sowa_plan_accept`,
  `sowa_slice_start`, `sowa_slice_resume`, `sowa_slice_close`,
  `sowa_slice_abort`, `sowa_slice_discard`, `sowa_slice_recover`, and
  `sowa_slice_status`. All eight slice and plan-acceptance tools are direct
  tools (`options: { codemode: false }`) that return text/JSON content in
  `Tool.Result`. Before executing the first task after plan approval (including
  auto-start turns after the plan gate), call `sowa_plan_accept` (or
  `plan accept --spec <spec> --plan <plan>`) with the spec and plan paths. It
  always commits the spec and plan markdown path-scoped: when worktree
  isolation is enabled it starts the isolated slice worktree and branch through
  the same lifecycle as `sowa_slice_start` and moves the session there; when
  isolation is disabled it commits only those docs in the current checkout and
  leaves execution in place. The CLI exposes `plan accept`, `slice start`,
  `status`, `resume`, `exec`, `close`, `abort`, `discard`, `recover`, and
  `teardown`, `config validate`, plus `portproxy install|status|uninstall`.
  Commands that need sandbox environment variables run in the worktree through
  `slice exec --slice <id> -- <command...>`.

`node scripts/slice.mjs config validate` is read-only: it resolves the project
root from the current directory (the nearest git root or nearest
`.sowa/config.json` ancestor), validates the configuration file schema and
cross-field rules, and checks sandbox `${VAR}` availability when sandbox is
enabled. It does not check slice-start prerequisites such as committed config or
compose files, `.gitignore`, a clean tree, the supported compose subset,
compose image policy, `sandbox.pre_start` hook execution, derived-path
conflicts, or the compose-directory `.env` policy.

Live OpenCode host tool registration and session moves, live WSL Podman stacks
and portproxy end-to-end traffic, and the elevated helper installation are
verified manually; unit tests mock those boundaries and report them as
`Not verified`.

### Locked Worktree Cleanup (Windows)

On Windows, Git can deregister a worktree while another process (for example
an MCP server, terminal, language server, or watcher) still uses the emptied
directory as its working directory. When forced removal of an unregistered,
empty worktree directory fails, SOWA deletes the slice branch, completes
close, reconcile, recover, discard, and teardown cleanup, and returns a
transient `Warning: ...` naming the empty `.worktrees/<slice-id>` path. Stop
the process holding that working directory and delete the empty directory
manually before reusing the slice id; SOWA rejects an existing
`.worktrees/<slice-id>` path at start.

If the worktree is still registered, or the directory cannot be removed and is
not an empty real directory, SOWA fails closed with `WORKTREE_REMOVE_FAILED`
naming the slice, path, branch, and cause. Stop processes that may use the
worktree as their working directory and run
`node scripts/slice.mjs slice recover --slice <slice-id>` (or the
`sowa_slice_recover` tool); state remains recoverable.

Failed start rollback and `handleSessionBoundary` auto-continuation that
complete with a deferred empty directory return no warning because there is no
successful lifecycle result to carry one. Stop the locking process and delete
the empty directory manually.

### Compose Derivation and .env Policy

The supported compose subset and compose-directory `.env` policy are enforced
fail closed; `skills/sowa-config/references/schema.md` documents the complete
contract, error mapping, and examples.

- **Supported compose subset:** block-style compose with a top-level
  `services:` mapping, short and long TCP port syntax, numeric host and
  container ports `1..65535`, optional `127.0.0.1` or `0.0.0.0` host IP
  normalized to `127.0.0.1`, optional `/tcp`, and literal unique
  `container_name` matching `^[A-Za-z0-9][A-Za-z0-9_.-]*$` without
  interpolation, where the derived `<projectName>-<value>` name is `<= 255`
  characters. Rejected constructs include anchors, aliases, and merge keys;
  flow-style for services, ports, or `container_name`; tab indentation in
  structural lines (tabs inside block-scalar bodies are scalar content);
  multi-document markers; `extends:` and `include:`; `LOOPBACK_IP` outside
  comments (including block-scalar content); UDP, SCTP, or other non-TCP
  protocols; port ranges; ephemeral or container-only ports; dynamic port
  interpolation; unsupported host IPs or IPv6; malformed or out-of-position
  `SOWA_HOST_PORT` references; and invalid, duplicate, or too-long
  `container_name`.
- **Derived output:** SOWA writes a deterministic LF sibling
  `.sowa-compose.generated.yml` with a `# Generated by SOWA; do not edit.`
  header in the slice worktree. Published TCP host ports become exact
  `${SOWA_HOST_PORT_<logicalPort>:?<message>}` tokens; standard ports use
  `SOWA host port <logicalPort>` as the message and legacy tokens preserve
  their message. Literal `container_name` becomes `<projectName>-<value>`.
  Port reallocation changes managed environment values only; derived content
  stays unchanged.
- **Legacy token acceptance:** exact legacy
  `${SOWA_HOST_PORT_<port>:?<message>}` tokens are accepted only in published
  host-port position and normalized; messages cannot contain quotes,
  backslashes, braces, dollar signs, or control characters. Malformed,
  non-exact, or out-of-position forms fail closed (`COMPOSE_INVALID_TOKEN`,
  with `COMPOSE_PORT_RANGE` only for an exact legacy token whose numeric value
  is outside `1..65535`). Legacy tokenized compose without a sandbox derived
  record (including literal `container_name`) keeps using the original compose
  path and creates no derived/exclude/record state.
- **Generated-file exclusion and lifecycle:** SOWA manages a local exclude
  entry in shared `<git-common-dir>/info/exclude` under a repo-local lock, so
  no manual `.gitignore` entry is required; the derived file and exclude
  machinery are never committed. They are preserved while the worktree exists.
  On worktree removal (rollback, close volumes, discard, or closed-pending
  teardown volumes) the derived file is removed with the worktree, and the
  exclude entry is removed only when no other slice or sandbox record
  references the same normalized derived path; shared exclude cleanup is
  reference-counted. When derivation is needed
  (`sandboxRecord.derivedComposeFile` present or `requiresDerivation: true`),
  resume and lifecycle operations refresh or regenerate a missing or stale
  derived file and repair a lost exclude entry; logical-port drift fails
  closed with `COMPOSE_PORTS_MISMATCH`, and an invalid or missing original
  compose fails closed instead of using a stale derived file.
- **Pre-start hook and image policy:** `sandbox.pre_start` is an optional
  single-line WSL hook command executed in the slice worktree via `sh -lc`
  after image policy acceptance and before compose mutation. After a successful
  hook, SOWA runs compose `down` (without `-v`, preserving named volumes) then
  `up -d`; hook failures throw `SANDBOX_PRE_START_FAILED` with bounded tail
  output and spawn no compose `down`/`up`. Image policy analyzes the
  effective compose before hook or compose commands and reports per-service
  `image` metadata (`literal`, `dynamic`, or `unsupported`) plus informational
  `hasBuild`.
  Without a hook or valid digest pin, `:latest`, untagged, and unclassifiable
  image expressions fail closed with `SANDBOX_IMAGE_POLICY_VIOLATION`, while
  other mutable tags warn; explicit `sandbox.allow_mutable_images: true`
  downgrades fail-closed cases to warnings. Warnings render as `Warning: ...`
  lines on CLI stderr and in plugin tool content for successful lifecycle
  results, including deleted `sowa_slice_close` and `sowa_slice_recover`
  results and discard/teardown results; warnings are returned transiently, are
  never persisted in slice or sandbox records, and failed operations do not
  return warnings.
- **Fail-closed errors:** examples include `COMPOSE_UNSUPPORTED_SYNTAX`,
  `COMPOSE_UNSUPPORTED_PORT`, `COMPOSE_DOTENV_MANAGED_KEY`,
  `COMPOSE_PORTS_MISMATCH`, `COMPOSE_DERIVED_PATH_CONFLICT`,
  `COMPOSE_DERIVED_REGENERATION_FAILED`, `COMPOSE_DERIVED_WRITE_FAILED`,
  `COMPOSE_DERIVED_NOT_IGNORED`, `GIT_LOCAL_EXCLUDE_FAILED`,
  `SANDBOX_PRE_START_FAILED`, and `SANDBOX_IMAGE_POLICY_VIOLATION`.
  `SANDBOX_PRE_START_FAILED` reports a hook non-zero exit or spawn failure
  before any compose mutation; `SANDBOX_IMAGE_POLICY_VIOLATION` reports
  fail-closed mutable or unclassifiable images before hook or compose spawn
  unless `sandbox.pre_start`, a valid digest pin, or
  `sandbox.allow_mutable_images: true` applies. See
  `skills/sowa-config/references/schema.md` for the complete contract and error
  mapping.
- **Compose-directory `.env` policy:** `SOWA_HOST_PORT_*` is always rejected
  with `COMPOSE_DOTENV_MANAGED_KEY`; `COMPOSE_PROJECT_NAME` is rejected only
  when the original compose interpolates it outside comments (including
  block-scalar content; `$$` escaping does not count); `LOOPBACK_IP` is always
  allowed in compose-directory `.env`, while the original compose still cannot
  reference it outside comments (`COMPOSE_LOOPBACK_IP`). A read failure reports
  `COMPOSE_DOTENV_READ_FAILED`. The `LOOPBACK_IP` and `COMPOSE_PROJECT_NAME`
  reserved keys in `sandbox.env` inside `.sowa/config.json` remain unchanged
  and are distinct from this compose-directory `.env` policy.

## Compaction and Auto-Start Execution (Opt-In)

Gate compaction and automatic execution are configured per repository in the
same committed `.sowa/config.json` used by slice isolation. Both sections are
optional; without the file or with missing sections SOWA keeps the existing
behavior (`manual` compaction and no automatic execution).

```json
{
  "compaction": {
    "mode": "manual",
    "method": "host"
  },
  "execution": {
    "auto_start": false
  }
}
```

Defaults: `compaction.mode: "manual"`, `compaction.method: "host"`,
`execution.auto_start: false`.

For a 1-2 task plan, plan-gate compaction is skipped. After validating the
repository-relative plan path, `sowa_compact` counts lines matching
`^### Task \d+:` in the saved plan. Counts of exactly 1 or 2 tasks set
`skipCompaction: true` and return skip-aware directives. In a fail-safe
fallback, 0 tasks, 3 or more tasks, or a read failure keep the normal
compaction path, and a read failure also logs a `[sowa]` warning. The decision
is recorded at tool-call time and is not recomputed after the plan file
changes.

- `compaction.mode`:
  - `manual` — for a 1-2 task plan skip, `sowa_compact` returns a directive to
    stop the turn, report the saved plan path, task count, and route, and wait
    for the owner's next message without asking for manual compaction; other
    plans keep the manual compaction directive that asks the owner to compact
    context manually.
  - `auto` — `sowa_compact` records the pending gate with `skipCompaction` and
    returns a skip-aware directive; for a skipped 1-2 task plan SOWA never
    requests host compaction. For other plans the plugin requests compaction
    through the host after the current turn succeeds.
  - `off` — `sowa_compact` returns a directive to continue without mentioning
    compaction; the stop gate still waits for the owner's next message.
- `compaction.method` — `"host"` only. SOWA delegates to `ctx.session.compact`;
  the host compaction pipeline owns summary/native selection, model, retention
  tokens, and background behavior. Any other value is invalid configuration.
- `execution.auto_start` — boolean, default `false`. `execution.auto_start: true`
  requires `compaction.mode: "auto"`; with any other mode validation fails and
  the plugin falls back to manual defaults. It applies only to the `plan_ready`
  gate and never to `slice_pass`.

Unknown keys, wrong types, or unsupported enum values are invalid. The plugin
logs a `[sowa]` warning and falls back to `manual` / `auto_start: false` without
breaking setup; the slice CLI and tools still fail closed on invalid
configuration. Configuration is re-read at each decision point (tool call,
compaction scheduling, and post-compaction decision), so edits apply without a
plugin reload. A missing sandbox environment variable still fails slice
preflight without disabling a valid compaction policy.

### Direct tool behavior

`sowa_compact` is registered as a direct tool (`options: { codemode: false }`)
for every repository shape. It accepts gate `plan_ready` with a
repository-relative `plan_path`, or gate `slice_pass` with `stage_id`,
`slice_id`, and `next_slice_id`. `slice_pass` requires `stage_id`, `slice_id`,
and `next_slice_id` and is only invoked when the stage framing Slice Map lists
a next slice. The tool validates that the framing file
`docs/superpowers/stages/<stage_id>-framing.md` exists under the resolved
repository root. The tool only validates policy and records pending intent and
returns a mode- and gate-specific directive; it never requests compaction or
starts execution itself. Child/subagent sessions are rejected. Invalid gate,
path, or slice context input returns an actionable error without recording
pending state. If the host lacks `ctx.event.subscribe`, `ctx.session.compact`,
or `ctx.session.prompt`, the tool warns and behaves like `manual`; for a 1-2
task plan skip it returns a manual-like no-compaction directive and records no
pending gate. The skip path reuses the `canAutomate()` capability predicate
(active event subscription plus `ctx.session.compact` and `ctx.session.prompt`)
even though it never calls `ctx.session.compact`.

In `auto` mode `sowa_compact` records the skip pending gate with
`skipCompaction: true` for a 1-2 task plan with either `execution.auto_start`
value; `manual` and `off` modes record no pending gate for skip directives. For
a non-skipped plan in `auto` mode the plugin requests compaction only after the
gate turn succeeds and correlates `session.compaction.started.data.inputID`
with the admitted request. Uncorrelated, coalesced, mismatched, failed, or
interrupted compaction fails closed without starting execution. For a skipped
plan the plugin never calls `ctx.session.compact`: on
`session.execution.succeeded` it re-reads policy and, with current
`execution.auto_start: true` and `canAutomate()` true, clears the pending gate
and injects one prompt that starts execution in a new turn in the same session
without compaction. With `execution.auto_start: false` or a policy changed away
from `auto`, it clears the pending gate without compaction or prompt; missing
runtime capabilities or a policy read failure clear it with a warning and
inject nothing; a rejected prompt logs a warning and is not retried. On a
correlated non-skipped `plan_ready` completion with current
`execution.auto_start: true`, the plugin injects one prompt that starts a new
turn to execute the saved plan; the `writing-plans` turn itself never starts
implementation. With `execution.auto_start: false`, compaction still runs in
`auto` mode but execution waits for the owner. For `slice_pass`, `auto` mode
compacts after the turn and injects one prompt that starts a new turn for
brainstorming and deep exploration of the next slice; `execution.auto_start`
applies only to the `plan_ready` gate and is not consulted for `slice_pass`.
That next-slice turn only begins brainstorming and deep exploration and never
starts plan execution or slice start directly. When the slice is the last slice
of its stage, was done with no stage framing, or has ambiguous stage framing or
an unparseable Slice Map, the workflow does not call `sowa_compact`, so no
compaction request and no prompt occur. Manual mode keeps the owner reminder
with the slice transition, and `off` omits compaction mention.

The owner plan-approval and route-override pause is removed only when
`execution.auto_start: true`; it is preserved in `manual`/`off` modes and in
`auto` mode with `execution.auto_start: false`. When execution waits for the
owner, the owner starts it in a separate message and may override the route.
The default execution route is `plan-executor` per task for every plan size.
The route does not depend on task count; there is no task-count route selection.

### Repository shapes and slice ordering

Compaction and auto-start never require git or a worktree:

- No `.sowa/config.json`: defaults (`manual`, `auto_start: false`); no
  compaction request and no prompt injection.
- Non-git directory with `.sowa/config.json`: policy is read from the nearest
  `.sowa` ancestor; auto compaction, skipped plan-gate compaction, and
  auto-start work in place without any git or worktree operation. Isolation
  configured without git still fails closed independently.
- Git repository, isolation disabled: policy is read from
  `<git root>/.sowa/config.json`; the auto flow with compaction or with skipped
  plan-gate compaction runs in the current checkout with no slice lifecycle
  call, and `sowa_plan_accept` commits the spec and plan markdown path-scoped
  before tasks run.
- Git repository, worktree isolation enabled: the auto-started execution turn,
  after compaction or after skipped compaction, still calls
  `sowa_plan_accept` with the repository-relative spec and plan paths before
  executing tasks; it commits the docs and starts the isolated slice worktree
  through the slice-start lifecycle, then executes the plan from the same
  repository-relative path in the slice worktree.

With worktree isolation active, SOWA calls `sowa_slice_close` unconditionally
after `slice-verifier` returns `PASS`, before the next-slice branch. This keeps
`sowa_slice_close` before `sowa_compact` with gate `slice_pass`; only a
successful close allows a next-slice call to schedule compaction. If close
fails, the workflow stops and escalates without scheduling compaction in both
the next-slice and no-next-slice cases. Without isolation, close is skipped and
the workflow follows the same next-slice branch directly: it calls
`sowa_compact` with gate `slice_pass` only when the next slice exists and
otherwise no compaction request or prompt occurs.

Live OpenCode V2 host behavior — direct `sowa_compact` tool registration,
`session.compaction.started.inputID` correlation and coalescing, event ordering,
prompt injection starting a new turn, skip-compaction prompt injection and
auto-start without compaction, and slice session moves during auto-started
turns — is verified manually; unit tests mock those host boundaries and report
them as `Not verified`. Runtime capability checks fail closed when these host
capabilities are unavailable.

## Checks

```bash
npm run check   # Validate agent contracts, permissions, and hygiene
npm test        # Run Node unit tests
```
