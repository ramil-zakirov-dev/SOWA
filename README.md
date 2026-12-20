# 🦉 SOWA

**SOWA (Superpowers OpenCode Workflow Agents)** — strict delivery gates and
independent verification for **OpenCode V2** on top of
[Superpowers](https://github.com/obra/superpowers).

Pure ESM JavaScript with zero runtime dependencies.

## What It Adds

| Agent | Role | Permissions |
| :--- | :--- | :--- |
| `stage-framer` | Frames a multi-slice stage boundary (seams, one-way doors, slice map) | Read-only + shell (`.env` denied) |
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

## Slice Isolation (Opt-In)

Slice isolation is opt-in through a committed `.sowa/config.json` at the
repository root. Without that file (or with isolation disabled via
`enabled: false`), SOWA behavior is unchanged and no worktree, WSL, Podman, or
`netsh` command runs.

When enabled:

- **Worktree** — each slice starts in `.worktrees/<slice-id>` on branch
  `feat/<slice-id>`. The main working tree must be clean except for the new
  untracked spec and plan, and `.worktrees/` must be committed in
  `.gitignore`. Execute tasks and verifiers in the worktree; close merges only
  after slice verification passes.
- **WSL Podman sandbox** — Compose must be a single self-contained file that
  publishes host ports as `127.0.0.1:${SOWA_HOST_PORT_<logical>:?<message>}`
  tokens; SOWA allocates unique loopback addresses and host ports per slice and
  always runs `podman compose` with an explicit `-p <project>` project name.
- **Portproxy helper** — Windows reaches slice addresses through an elevated
  one-time helper install:
  `node scripts/slice.mjs portproxy install` (then `status` or `uninstall`).
  Normal slice work stays unelevated.
- **CLI and plugin tools** — plugin tools cover `sowa_slice_start`,
  `sowa_slice_resume`, `sowa_slice_close`, `sowa_slice_abort`,
  `sowa_slice_discard`, `sowa_slice_recover`, and `sowa_slice_status`. The CLI
  exposes `slice start`, `status`, `resume`, `exec`, `close`, `abort`,
  `discard`, `recover`, and `teardown`, plus `portproxy install|status|uninstall`.
  Commands that need sandbox environment variables run in the worktree through
  `slice exec --slice <id> -- <command...>`.

Live OpenCode host tool registration and session moves, live WSL Podman stacks
and portproxy end-to-end traffic, and the elevated helper installation are
verified manually; unit tests mock those boundaries and report them as
`Not verified`.

## Checks

```bash
npm run check   # Validate agent contracts, permissions, and hygiene
npm test        # Run Node unit tests
```
