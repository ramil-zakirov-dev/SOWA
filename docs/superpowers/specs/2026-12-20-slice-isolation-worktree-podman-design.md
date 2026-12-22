# SOWA Slice Isolation: Worktree + WSL Podman Compose + Loopback Portproxy

## Context and Intent

SOWA currently registers six workflow subagents and injects workflow rules; all
slice work runs in the current checkout and shell. Repositories with a Podman
Compose development stack need each slice to work in its own git worktree and
against its own infrastructure stack so parallel or interrupted slices never
contaminate the integration branch or collide on host ports.

Podman runs inside WSL. Windows can reach WSL services through WSL localhost
forwarding only on `127.0.0.1`; a stack published on `127.0.0.x` inside WSL is
reachable inside WSL but not from Windows. `netsh interface portproxy` bridges a
Windows `127.0.0.x:<logical>` listener to `127.0.0.1:<unique>`, which WSL
forwards to the same `127.0.0.1:<unique>` port inside WSL. That operation
requires elevation, so it is performed by a one-time installed privileged
helper, not by granting elevation to OpenCode.

This is a single slice of SOWA; stage framing is not applicable.

## Goals

- Make slice isolation opt-in per repository through a committed configuration
  file; with isolation disabled SOWA behavior is unchanged and no worktree,
  WSL, Podman, or `netsh` command is executed.
- Before leaving planning, require the main working tree to be clean except
  for the current slice's new, untracked spec and plan files; stop with a clear
  message if anything else is dirty.
- Transfer the uncommitted spec and plan into a new worktree on a slice branch
  and commit them there, never on the integration branch before closure.
- Allocate a unique loopback address and unique WSL host ports per slice,
  start the Podman Compose stack in WSL, wait for health, and publish the
  logical addresses to Windows through the privileged portproxy helper.
- Run the execution loop and verifiers inside the worktree with sandbox
  environment variables available to commands; the orchestrator remains the
  sole committer after `task-verifier PASS`, while verifiers stay read-only.
- Invoke `slice close` only after `slice-verifier PASS` as workflow discipline;
  `close` enforces structural preconditions (clean worktree and main, unchanged
  integration branch, at least one commit beyond the docs commit), merges the
  slice branch, and tears down idempotently. It does not claim to prove that a
  verifier ran.
- Persist every lifecycle transition durably so concurrent commands, session
  moves, crashes, and partial cleanup can be recovered without losing work or
  destroying a worktree a live session still uses.
- Keep slice/worktree records and sandbox allocations as separate lifetimes so
  abort, resume, discard, and deferred teardown remain recoverable.

## Non-Goals

- Docker or native Windows/macOS container runtimes; `wsl-podman` is the only
  supported sandbox runtime in this slice.
- UDP port forwarding through `netsh`; only TCP `v4tov4` rules are managed.
- Changes to `superpowers-multiagents`.
- A general workflow configuration engine or arbitrary toggleable gates; only
  the settings listed in this document are configurable.
- Automatically resolving merge conflicts or merging if the integration branch
  or main working tree changed after slice start.
- Mechanical proof that `slice-verifier` produced a verdict; close relies on
  workflow discipline plus structural checks listed in this document.
- Managing secrets inside `.sowa/config.json`; secrets stay in ignored files
  copied into the worktree or in the process environment.

## Constraints and Verified Facts

- SOWA is pure ESM JavaScript with zero runtime dependencies; tests use
  `node --test` and contracts use `npm run check`.
- Target host: WSL Podman 4.9.3 with `podman-compose 1.0.6`; rootless Podman can
  bind `127.0.0.x:<port>` inside WSL, but Windows cannot connect to that address
  directly. A WSL process or Podman port published on WSL `127.0.0.1:<port>` is
  reachable on Windows `127.0.0.1:<port>`.
- Verified in the installed `podman-compose 1.0.6` source:
  - it changes directory to the compose file's directory;
  - it loads `.env` from that directory and applies those values **over** the
    process environment;
  - it uses `-p` (project name argument) ahead of top-level `name:` only when
    `-p` is supplied, otherwise `name:` wins over `COMPOSE_PROJECT_NAME`;
  - it loads `extends.file` and interpolates it with the merged environment
    without SOWA validating that external file.
- `netsh interface portproxy add v4tov4 ...` fails without administrator
  elevation (`The requested operation requires elevation`). OpenCode sessions
  run unelevated.
- Windows portproxy rules are TCP-only. SOWA's loopback addresses are
  `127.0.0.2`..`127.0.0.255` (never `127.0.0.1`).
- OpenCode V2 plugins can register tools, move a session to another directory
  at a delivery boundary, and mutate session state through the plugin context.
  Live host behavior of `session.move` and custom tool registration must be
  verified during implementation; unit tests mock the V2 context. A host that
  cannot move a session fails closed before any worktree/stack mutation.

## Configuration

Committed file: `.sowa/config.json` at the repository root. Missing file means
all isolation is disabled. JSON with no comments; unknown keys and invalid
types/values fail closed with an actionable error before any mutation. The
config file itself must be committed in the main working tree before isolation
starts; an uncommitted `.sowa/config.json` is treated as a dirty path.

```json
{
  "worktree": {
    "enabled": false,
    "copy": [".env"]
  },
  "sandbox": {
    "enabled": false,
    "runtime": "wsl-podman",
    "wsl_distro": null,
    "compose_file": "docker-compose.yml",
    "health_service": "postgres",
    "health_timeout": 60,
    "env": {
      "pg_dsn": "postgresql://user:pass@{ip}:5432/db"
    },
    "teardown": {
      "on_verified_closed": "volumes",
      "on_failed": "containers"
    }
  }
}
```

Defaults and validation:

| Key | Type | Default | Rules |
|---|---|---|---|
| `worktree.enabled` | bool | `false` | Opt-in git worktree lifecycle. |
| `worktree.copy` | string[] | `[]` | Repo-relative paths copied into the worktree; each must be a regular file inside the project root (after resolving symlinks), not tracked at `HEAD`, and ignored by the worktree's own git. |
| `sandbox.enabled` | bool | `false` | Requires `worktree.enabled: true`; otherwise config is invalid. |
| `sandbox.runtime` | string | `"wsl-podman"` | Only `"wsl-podman"` accepted. |
| `sandbox.wsl_distro` | string or null | `null` | `null` uses the default WSL distro; non-empty string selects `wsl -d <distro>`. |
| `sandbox.compose_file` | string | `"docker-compose.yml"` | Required when sandbox is enabled; repo-relative path inside the project root, must be tracked at `HEAD` and clean in main (so it exists in the worktree), and must exist in the worktree after creation. Nested paths are allowed and define the compose base directory. |
| `sandbox.health_service` | string or null | `null` | Omit/null skips health polling; string polls that compose service until healthy. |
| `sandbox.health_timeout` | positive number | `60` | Seconds; timeout fails closed. |
| `sandbox.env` | object of strings | `{}` | Agent environment templates. Preflight validates and fails closed if any referenced `${VAR}` is missing from the current process environment. Supports `${VAR}` from the process environment first, then `{ip}` and `{project}` substitution. Any other `{token}` is rejected at load time. `LOOPBACK_IP` and `COMPOSE_PROJECT_NAME` are reserved and rejected as declared keys. Rendered values override inherited process-environment entries of the same name. |
| `sandbox.teardown.on_verified_closed` | enum | `"volumes"` | `"volumes"`, `"containers"`, or `"none"`. |
| `sandbox.teardown.on_failed` | enum | `"containers"` | `"volumes"`, `"containers"`, or `"none"`. |

Only unrendered `sandbox.env` templates are written to state (under
`<git-common-dir>/sowa/`); rendered values and resolved `${VAR}` secrets are
never persisted there. `slice exec` re-renders templates from its current
process environment and fails closed with the missing variable name. Reserved
and declared keys overwrite inherited process-environment entries.

Identity and naming:

- Slice id canonicalization applies to the default (plan filename without
  `.md`) and custom ids: lowercase; replace non-`[a-z0-9]` runs with single `-`;
  trim leading/trailing `-`; if the result is longer than 48 characters, use
  `slug.slice(0, 39)` with trailing `-` removed, plus `-` plus the first 8 hex
  characters of `sha256(normalizedSlug)`, which is at most 48 characters. An
  empty result is invalid. Canonical id matches `^[a-z0-9][a-z0-9-]{0,47}$` and
  is used as the state key; collisions are rejected.
- Worktree path is `<main-root>/.worktrees/<slice-id>`; branch is
  `feat/<slice-id>`. The worktree path must be ignored by git before any
  mutation (`git check-ignore` on the planned path); otherwise start stops and
  tells the owner to add `.worktrees/` to the committed `.gitignore`. SOWA's
  own repository adds `.worktrees/` to `.gitignore` as part of this slice.
- Compose project name is `sowa-<slice-id>-<repo-hash-8>`, where the hash is
  derived from the canonical main worktree path, avoiding collisions between
  repositories and Windows case folds. It is always passed explicitly as `-p`
  to `podman compose`, so top-level `name:` in the compose file is ignored.

Runtime state never lives under `.sowa/`; it lives in `<git-common-dir>/sowa/`
(normally `.git/sowa/`) so it is shared by the main checkout and all worktrees,
never committed, and needs no `.gitignore` edits. Global cross-project
allocation records, locks, and portproxy owner files live under the user's
local SOWA data directory (`%LOCALAPPDATA%\SOWA\` on Windows).

## Compose Contract for WSL Podman

Compose must be a **single self-contained file**; `extends:` with external files
and `include:` are rejected by validation. Because Windows cannot reach WSL
loopback aliases directly, Compose must publish host ports on WSL `127.0.0.1`
with a per-slice unique port, while client-facing addresses keep the logical
port on the slice's `127.0.0.x` address:

```yaml
services:
  postgres:
    ports:
      - "127.0.0.1:${SOWA_HOST_PORT_5432:?}:5432"
```

Validation and execution rules:

- Compose base directory is `dirname(worktree/<compose_file>)`. Per Compose
  semantics, relative bind mounts, build contexts, and the root `.env` resolve
  against that directory; SOWA runs the provider with the worktree as initial
  cwd and the provider changes directory to that base itself.
- Token grammar is exact and lexical: only
  `${SOWA_HOST_PORT_<logicalPort>:?<message>}` is accepted, where
  `<logicalPort>` is decimal `1..65535` with no leading zeros and `<message>`
  contains no `}` or newline. Any other `SOWA_HOST_PORT` form (bare, `:-`,
  `-`, `:+`, `+`, `$$`, unbraced `$SOWA_HOST_PORT_...`, malformed braces) is an
  error. YAML full-line and unquoted inline comments are ignored; a token on a
  line containing `/udp` or a UDP port suffix is rejected. A compose file with
  zero tokens is allowed (no published ports, therefore no portproxy rules).
- Any reference to `LOOPBACK_IP` outside comments is an error. Any non-comment
  mapping key `extends:` or `include:` is an error (conservative lexical scan;
  false positives fail closed). Only the declared compose file is considered;
  it must not reference external compose files.
- The compose base directory's `.env` file is parsed for key names only (never
  log or persist values). If it defines `LOOPBACK_IP`, `COMPOSE_PROJECT_NAME`,
  or any `SOWA_HOST_PORT_*` key (including `export KEY=` form), start fails
  closed before mutation; other keys remain available for project
  interpolation as usual.
- SOWA allocates one unique free TCP port per discovered logical port per
  slice. The logical port is published on `127.0.0.x`; the allocated port is
  the WSL host port and the `portproxy` connect port.
- The compose command runs in WSL with explicit environment args:
  `wsl -d <distro> --cd <worktree-windows-path> -- env -u LOOPBACK_IP
  COMPOSE_PROJECT_NAME=<project> SOWA_HOST_PORT_<n>=<port> ... podman compose
  -p <project> -f <compose_file> ...`. Every managed variable is passed
  explicitly; SOWA does not rely on Windows environment inheritance or
  `WSLENV`, and unsets inherited `LOOPBACK_IP`. Because `podman-compose 1.0.6`
  overlays compose-directory `.env` over process env, managed keys are
  rejected there instead of assuming process env wins. `-p` always overrides
  any top-level `name:`.
- Client-facing environment exposes `LOOPBACK_IP=127.0.0.x` and every rendered
  `sandbox.env` value. `{ip}` expands to that loopback address; `{project}`
  expands to the compose project name.
- Only TCP published ports are supported by the portproxy helper. Logical ports
  are unique per compose stack; allocation failure after exhausting free ports
  is a hard error.

## Elevated Portproxy Helper

Installation is a one-time, user-confirmed elevated operation; normal slice
operations remain unelevated.

### Components

- Protected payload under `C:\ProgramData\SOWA\portproxy\` (Administrators and
  SYSTEM full control; standard users cannot modify the helper script or its
  ownership ledger). The installer copies the helper implementation there; the
  scheduled task never executes a script from a user-writable SOWA checkout.
- A Windows scheduled task registered by the installer that runs as SYSTEM with
  highest privileges. Its task ACL allows the installing user to start it
  without elevation by task name.
- Per-owner desired-state documents under the user's local SOWA data directory
  (`%LOCALAPPDATA%\SOWA\portproxy\owners\<owner-key>.json`), where the owner key
  is a hash of the canonical project root. Each project/SOWA instance writes
  only its own file; a project cannot erase another project's rules. The helper
  reads all owner files and reconciles their union under a global helper mutex.
- An ownership ledger in the protected directory listing only portproxy rules
  SOWA created, plus a result file per owner carrying the last request id and
  success/error detail.

### Sync Protocol and Lock Order

1. SOWA acquires its owner portproxy lock **before** writing the desired-state
   document and holds it through task trigger, result wait, and verification.
   It then writes its owner desired-state document atomically with an
   increasing request ID and the complete set of that owner's rules:
   `{ listenAddress: "127.0.0.x", listenPort, connectAddress: "127.0.0.1", connectPort }`.
2. SOWA triggers the scheduled task without elevation and waits with a bounded
   timeout for a result matching its request ID. Concurrent syncs for the same
   owner serialize on the owner lock; a stale or mismatched result is ignored
   and the wait fails closed.
3. Fixed SOWA lock acquisition order everywhere is: project/slice lock →
   global allocation lock → owner portproxy lock. Locks are released in reverse
   order. The helper's reconcile mutex is internal to the SYSTEM task and SOWA
   never holds it; helper file reads are atomic, so no deadlock cycle exists.
4. The helper validates every rule strictly: `listenAddress` in
   `127.0.0.2..127.0.0.255`, `connectAddress` exactly `127.0.0.1`, ports
   integers in `1..65535`, no duplicate listen endpoints within one owner. It
   rejects any listen endpoint claimed by two owners with different targets.
   It never executes arbitrary commands.
5. The helper compares current `netsh interface portproxy show v4tov4` rules
   with the ledger and desired union: it adds missing owned rules, removes
   owned rules no longer desired by any owner, and never touches rules it does
   not own. If a desired endpoint is occupied by an unowned rule with
   different settings, the sync fails closed and reports the conflict; no rule
   is silently overwritten.
6. Ownership is updated write-ahead so partial `netsh` execution is
   recoverable: before adding a rule the helper persists it in the ledger as
   owned; if `netsh add` fails the next sync reconciles the desired/actual
   state. For removal the rule is deleted from `netsh` first and from the
   ledger only after deletion succeeds (or the rule is already absent). A
   failure mid-sync returns an error and leaves a consistent ledger that the
   next sync can reconcile.
7. `portproxy uninstall` is elevated and removes the task, helper files, owner
   files, and every ledger-owned rule; if any owned rule cannot be removed it
   reports the failure and refuses to silently drop ownership.

Installation, uninstallation, and status checks are exposed through the SOWA
CLI (`portproxy install`, `portproxy uninstall`, `portproxy status`). Install
and uninstall spawn an elevated PowerShell process through UAC; status and sync
stay unelevated. If the helper is missing, outdated, or the task cannot be
started, slice start fails closed with the exact elevated install command and
does not create a worktree or stack.

## Slice Lifecycle

### Records, Phases, and State Model

Two separate records under `<git-common-dir>/sowa/`:

- **Slice record** `slices/<slice-id>.json` owns the worktree, branch, base
  SHAs, docs backup, session binding, `pendingMove`, lifecycle phase, and
  cleanup checkpoint. It exists from start until the worktree/branch are
  legitimately removed (close cleanup, discard, or explicit teardown of a
  closed slice).
- **Sandbox record** `sandboxes/<slice-id>.json` owns the loopback IP, port
  allocation, compose project name, compose file/base metadata, and stack
  lifecycle. It exists exactly as long as the stack's volumes exist:
  destroying volumes deletes this record and frees the allocation. Keeping
  volumes (including a stopped stack) keeps the record so re-`up` uses the
  same address/ports.

Phase matrix:

| Phase | Meaning | Allowed transitions |
|---|---|---|
| `starting` | Start transaction in progress, checkpointed substeps (worktree, docs transfer, copy, docs commit, stack, portproxy). | → `awaiting_session_move` (plugin start, move requested) or `active` (CLI start); → `rolling_back` on failure. |
| `awaiting_session_move` | Start resources ready; `pendingMove` (reason `start`, target worktree) sent to the bound session. | → `active` after confirmation session directory = worktree; mismatch/rejection → `rolling_back`. |
| `rolling_back` | Idempotent rollback of an incomplete/failed start; `pendingMove` (reason `rollback`, target main) must be confirmed before worktree deletion. | → record deleted after rollback complete. |
| `active` | Normal slice execution; session bound to slice. Optional `pendingMove` (reason `resume`) transitions binding. | → `aborted` on abort; → `closing_merged` on close; resume confirmation clears `pendingMove`. |
| `aborted` | Execution stopped before PASS; no merge; worktree and branch retained. | → `active` on resume (after stack/portproxy and move confirmation); → `discarding`; stays `aborted` on failed resume. |
| `closing_merged` | Fast-forward merge recorded in main (`merged_sha`). | → `closing_cleanup`. |
| `closing_cleanup` | Idempotent stack teardown and portproxy reconciliation per teardown mode, with checkpoint substeps. | → `closing_return_session` (plugin session) or directly to `closed_pending_teardown`/`closing_remove_worktree` (CLI/no session). |
| `closing_return_session` | `pendingMove` (reason close, target main) sent; destructive worktree cleanup not yet done. | → `closing_remove_worktree` (volumes mode) or `closed_pending_teardown` (containers/none) after confirmation session directory = main. |
| `closing_remove_worktree` | Session confirmed out; removing worktree/branch and deleting records. | → record deleted. |
| `closed_pending_teardown` | Merged/closed but containers/volumes retained; worktree, branch, records, and sandbox allocation retained for later `teardown`. No live session bound. | → `closing_cleanup` on `slice teardown --volumes`; → `discarding` on discard. |
| `discarding` | Unmerged slice being destroyed (`pendingMove` reason discard target main checked before worktree removal); checkpointed cleanup. | → record deleted. |

`pendingMove` is `{ sessionId, targetDirectory, reason: "start"|"resume"|"close"|"rollback"|"discard" }`.
A resume from a different session updates the session binding only after the
new session's directory is confirmed as the worktree; the previous session is
no longer bound. CLI lifecycle commands execute the same core transitions
without calling `session.move`; for a slice with a live session binding,
destructive CLI commands refuse unless the binding is cleared.

Global allocation registry: `%LOCALAPPDATA%\SOWA\allocations.json` plus a lock
file and project locks serialize allocation across projects so two projects
cannot take the same loopback address or host port. Loopback IP allocation
starts deterministically from the slice id's hash in `127.0.0.2..255`, skipping
IPs held by any live allocation record; host ports are probed free on both
Windows `127.0.0.1` and WSL `127.0.0.1` and never reused while recorded. The
helper's duplicate-endpoint rejection is a second line of defense.

### Start and Cleanliness Gate

`slice start` is invoked with the current slice's spec path, plan path, and an
optional slice id (canonicalized as described above). Brainstorming, spec
review, and plan writing stay on the main checkout; the spec and plan are
created there as new untracked files without committing.

Preflight order, with zero mutation on any failure:

1. Load and validate `.sowa/config.json`; require isolation enabled. For a
   plugin-tool start, verify `ctx.session.move` capability. When sandbox is
   enabled, verify the helper is installed, current, and reachable; validate
   templates by resolving `${VAR}` from the current process environment and
   validate the compose file plus its base-directory `.env` (tracked at `HEAD`,
   clean in main, no `LOOPBACK_IP`, no `extends`/`include`, valid tokens, TCP
   only, nested path inside repo, no managed keys in `.env`).
2. Resolve the main worktree root and current integration branch; refuse to
   start from a linked worktree or detached `HEAD`.
3. Check `.worktrees/<slice-id>` is ignored by git; otherwise stop with the
   `.gitignore` instruction.
4. Run `git status --porcelain=v1 -z --untracked-files=all` (NUL-parsed,
   staged, unstaged, and untracked; ignored files excluded). The dirty set must
   be exactly the two supplied spec and plan paths, both existing regular files
   inside the repository, untracked, and not tracked at `HEAD`. If either is
   tracked/committed or clean, or any other path is dirty, stop with a clear
   warning listing the actual dirty paths and the rule; nothing is created.
5. Refuse if slice state, sandbox state, worktree, branch, or allocation for
   this slice id already exists (use `resume`/`teardown`/`discard` instead).
6. Back up the two spec/plan files under
   `<git-common-dir>/sowa/slices/<slice-id>/docs/` for rollback, write slice
   state `starting`, and create `.worktrees/<slice-id>` on new branch
   `feat/<slice-id>` from current `HEAD`.
7. Transfer the two spec/plan files byte-identically into the worktree, then
   delete them from the main working tree so main matches `HEAD`.
8. Copy `worktree.copy` files into the worktree using the four safety checks.
9. Verify main `git status --porcelain=v1 -z --untracked-files=all` is
   completely empty. Commit only the spec and plan on the slice branch
   (`docs(slice): ...`), creating the docs commit. Record
   `integration_base_sha` = original main `HEAD` before step 6 and
   `slice_base_sha` = docs commit SHA (`<slice-base>` for verification; first
   task's `<task-base-sha>` is this docs commit).
10. If sandbox is enabled, allocate IP/ports under the global allocation lock,
    write sandbox state, start the compose stack in the worktree via WSL Podman
    with explicit env and `-p`, wait for health, sync the portproxy helper, and
    verify rules are active.
11. Plugin tool requests `ctx.session.move({ sessionID, directory: worktree })`.
    If confirmation is not observable in the same step, persist phase
    `awaiting_session_move` with `pendingMove`; the plugin's session context
    guard confirms the directory on the next boundary before any generation
    proceeds and transitions to `active`. CLI start completes in `active`
    without moving a session and prints the worktree path.

Any failure during steps 6-11 sets phase `rolling_back` and rolls back
completely and idempotently: ensure the bound session is returned to main if
it was moved (confirmed before deleting the worktree), stop and remove any
started compose resources (`down -v`), clear the owner's portproxy desired
state and sync, remove the worktree and branch, restore the transferred
spec/plan as untracked files in the main checkout from the docs backup, delete
slice/sandbox/global allocation records, and delete the docs backup. If any
rollback step cannot complete (e.g., session cannot be confirmed out of the
worktree), state remains in `rolling_back` and `slice recover` resumes it;
the plugin guard blocks generation until resolved.

### Plugin Session Guard and `resume`

The plugin registers a session context guard (in addition to workflow
bootstrap). On each generation boundary for a session bound to a slice:

- `awaiting_session_move` (reason `start`): if the session directory equals
  the worktree, transition to `active`; otherwise (move rejected or directory
  still not the worktree) trigger automatic `rolling_back` (move session to
  main if needed, verify, then rollback). If automatic rollback cannot finish,
  keep `rolling_back`, block generation with a clear error, and point to
  `slice recover`.
- `active`: if the session directory is not the worktree, block generation
  with an explicit mismatch error and direct the owner to `slice resume` or
  `slice abort`; do not auto-rollback active work.
- `pendingMove` with reason `resume`: confirm directory = worktree, clear
  `pendingMove`, transition/keep `active`; on mismatch/rejection leave the
  previous phase and block with error.
- `closing_return_session` / `pendingMove` reason `close`: if session
  directory equals main, continue final cleanup (`closing_remove_worktree` or
  `closed_pending_teardown`); otherwise re-request move and keep worktree
  intact; never delete the worktree before confirmation.
- `rolling_back` / `pendingMove` reason `rollback` or `discarding`: if session
  directory equals main, continue cleanup; otherwise move/retry and block;
  never delete the worktree before confirmation.

`slice resume` is valid for `active` or `aborted` slices only: it ensures the
stack is up (reusing the sandbox allocation if its volumes record survives,
otherwise allocating/taking a fresh one) and syncs portproxy, then sets
`pendingMove` reason `resume` toward the worktree (plugin) or updates state
(CLI). It is refused for closed slices.

### Running in the Worktree

The main session moves to the worktree after start; child sessions and
subagents created afterward inherit that working directory. `plan-executor`
implements in the worktree; `task-verifier` and `slice-verifier` are read-only
and verify there; the orchestrator (main session) commits task changes in the
worktree only after `task-verifier PASS` (existing workflow ownership rule).
The integration branch checkout remains untouched during execution.

Everything works through explicit slice selection:

- Plugin lifecycle tools (`sowa_slice_start`, `sowa_slice_resume`,
  `sowa_slice_close`, `sowa_slice_abort`, `sowa_slice_discard`,
  `sowa_slice_recover`, `sowa_slice_status`) accept an explicit slice id for
  all operations except `start` (which returns the canonical id). `status`
  without an id lists all slices.
- CLI commands (`slice status|resume|close|abort|discard|recover|teardown|exec`)
  require `--slice <id>`, except `slice exec` may omit it when its cwd is inside
  exactly one recorded worktree, in which case that slice is resolved
  uniquely. Ambiguity or invocation from main without `--slice` is an error.
- Subagents receive the resolved CLI invocation path from the plugin at
  runtime; committed files contain no machine-specific paths.

`slice exec -- <command...>` runs on the Windows host with:

- working directory = slice worktree;
- environment = current process environment plus rendered sandbox variables
  (`LOOPBACK_IP`, `COMPOSE_PROJECT_NAME`, and every `sandbox.env` entry),
  overriding inherited names; missing `${VAR}` fails closed;
- `.exe` commands spawned directly with argv; `.cmd`/`.bat` shims resolved via
  `PATHEXT` and executed through `cmd.exe /d /s /c` with deterministic quoting;
  stdio streamed and the child exit code returned unchanged.

`slice status` reports slice id, phase, pending move, worktree path, branch,
integration branch, base SHAs, sandbox allocation/stack status, and helper
status.

### Close

`slice close` is invoked by the workflow only after `slice-verifier PASS`; it
enforces structural preconditions and does not mechanically verify that a
verifier ran. The initial preconditions apply only when first entering from
`active`; continuation phases verify their own consistency (recorded phase,
session/directory confirmation, main branch and `merged_sha` consistent with
recorded merge):

- slice record exists in phase `active` and its sandbox (if any) is healthy;
- worktree has no staged, unstaged, or untracked non-ignored changes
  (`git status --porcelain=v1 -z --untracked-files=all`);
- main checkout is on the recorded integration branch, its `HEAD` equals
  `integration_base_sha`, and main `git status --porcelain=v1 -z
  --untracked-files=all` is empty (ignored files allowed);
- slice branch contains at least one commit beyond the docs commit
  (`slice_base_sha`).

Before merging, close also checks for a previously completed merge (crash
between `git merge --ff-only` and state write): if main is still on the
recorded integration branch, `integration_base_sha` is an ancestor of main
`HEAD`, and main `HEAD` equals the slice branch tip, it records
`closing_merged` with `merged_sha` and continues cleanup without re-merging.
Any other moved/diverged main state fails closed.

Close then executes recoverable phases stored in slice state:

1. Fast-forward merge `feat/<slice-id>` into the integration branch in main
   (`git merge --ff-only`); on conflict/divergence fail closed with no
   cleanup. Persist phase `closing_merged` with `merged_sha`.
2. `closing_cleanup`: apply `teardown.on_verified_closed` with checkpointed
   substeps:
   - `volumes`: `podman compose down -v`; clear portproxy rules; delete sandbox
     record and allocation; proceed to session return and worktree removal.
   - `containers`: `podman compose down` (volumes kept); remove portproxy
     rules while stopped; keep sandbox record and volumes.
   - `none`: leave stack running and portproxy rules active; keep sandbox
     record.
3. If a plugin session is bound, set phase `closing_return_session` with
   `pendingMove` reason `close` target main and wait for directory
   confirmation; worktree, branch, and slice record remain intact until
   confirmation. A repeated `slice close` or the session guard continues the
   move/cleanup idempotently.
4. After confirmation (or CLI/no-session path):
   - `volumes`: phase `closing_remove_worktree`; remove worktree and merged
     slice branch, delete slice record and docs backup; session now in main.
   - `containers`/`none`: phase `closed_pending_teardown`; retain worktree,
     merged slice branch, sandbox record, and slice record until explicit
     teardown/discard; session is in main.

`slice teardown --volumes` on `closed_pending_teardown` runs `down -v`, clears
portproxy rules, deletes sandbox allocation, removes worktree and merged
branch, and deletes slice record. `slice teardown` without `--volumes` stops
containers but keeps volumes, worktree, branch, and records (state lifetime
invariant); it does not delete the slice record.

### Abort, Discard, Resume, and Teardown

`slice abort` is used when execution stops before verification passes (hard
blocker, second task-verifier failure, or owner stops work). It never merges.
It sets phase `aborted`, requests session return to main (confirmed before
destructive cleanup as above), and applies `teardown.on_failed`:

- `volumes`: `podman compose down -v`; clear portproxy; delete sandbox record
  and allocation; keep slice record, docs backup, worktree, and branch for
  diagnosis. `slice resume` later creates a fresh sandbox allocation/stack
  (new empty volumes) and continues on the same worktree/branch.
- `containers`: `podman compose down`; remove portproxy while stopped; keep
  volumes, sandbox record, worktree, branch, and slice record. `slice resume`
  reuses the same allocation/volumes.
- `none`: leave stack running and portproxy active; keep all records, worktree,
  and branch. `slice resume` reattaches to the same allocation.

Task-level FAIL retries do not trigger abort or teardown; the stack stays up
across retries.

`slice discard --slice <id> [--force]` explicitly destroys an unmerged slice in
`active`, `aborted`, or `closed_pending_teardown` phase: it never merges,
refuses a dirty worktree unless `--force` is given, runs `podman compose
down -v`, clears portproxy, deletes sandbox/allocation, requests session return
to main (confirmed before worktree deletion), removes worktree and deletes the
slice branch (unmerged), and deletes slice record and docs backup. Discard is
always `down -v`; it leaves no volumes or allocation behind.

Manual `slice teardown [--volumes]` stops the active/aborted stack (`down` or
`down -v`), syncs portproxy rules away when stopped, and deletes the sandbox
record only when volumes are destroyed; the slice record/worktree/branch are
retained for an active or aborted slice, and removed only when tearing down a
`closed_pending_teardown` slice with `--volumes`. The state-lifetime invariant
is enforced: sandbox record exists exactly as long as its volumes do.

### Crash Recovery

`slice recover --slice <id>` (CLI and `sowa_slice_recover`) reconciles an
interrupted transition idempotently, and lifecycle commands also run the same
reconciliation for their slice:

- `starting`: continue the documented rollback using state checkpoints and
  docs backup; restore main spec/plan, remove partial resources, delete state.
- `awaiting_session_move`: if the bound session can be confirmed in the
  worktree, transition to `active`; otherwise roll back start (session back to
  main confirmed before worktree removal).
- `rolling_back`: continue rollback to completion.
- `active` with main `HEAD` equal to slice branch tip and `integration_base_sha`
  an ancestor: record `closing_merged` and continue close cleanup; any other
  main divergence fails closed.
- `closing_merged` / `closing_cleanup` / `closing_return_session` /
  `closing_remove_worktree`: continue from recorded checkpoints; never remove
  worktree before session return confirmation.
- `discarding`: continue discard cleanup with the same session-confirmation
  rule.
- `aborted`: no automatic mutation; reported in status.

## Plugin and Workflow Integration

- Plugin core (`index.js`) registers OpenCode V2 tools for lifecycle actions
  that must move the session or run with the plugin context
  (`sowa_slice_start`, `sowa_slice_resume`, `sowa_slice_close`,
  `sowa_slice_abort`, `sowa_slice_discard`, `sowa_slice_recover`,
  `sowa_slice_status`) and the session context guard described above. Tool
  registration failures are isolated like agent registration failures and
  never break plugin setup.
- Core isolation logic is dependency-free Node modules under `scripts/`
  (config, git/worktree, sandbox/WSL Podman, portproxy helper protocol,
  state/locks, CLI), importable by both plugin tools and CLI and directly
  unit-testable.
- `rules/workflow.md` adds a conditional isolation section: when worktree
  isolation is enabled, after the plan is approved and before execution, call
  `sowa_slice_start`; if the main tree is dirty or the worktree path is not
  ignored, stop and warn; execute tasks and verifiers in the worktree passing
  the slice id; use `slice exec --slice <id>` for sandbox-dependent commands;
  call `sowa_slice_close` only after `slice-verifier PASS`; call
  `sowa_slice_abort` on unrecoverable execution failure; use `slice discard`
  to abandon an unmerged slice and `slice recover` after interrupted
  transitions. With isolation disabled, no isolation tool has side effects and
  existing workflow words apply unchanged.
- Agent prompt contract updates: `plan-executor`, `task-verifier`, and
  `slice-verifier` are told to use the injected SOWA CLI wrapper for commands
  that require sandbox environment variables, to operate in the session
  directory (worktree), and that only the orchestrator commits (verifiers stay
  read-only).
- `scripts/check-contracts.mjs` validates the new required tokens in workflow
  rules and agent prompts and keeps existing hygiene rules.

## Failure Handling Summary

| Situation | Behavior |
|---|---|
| Isolation disabled / no config | Existing SOWA behavior; no worktree, WSL, Podman, or netsh calls. |
| Invalid config, missing/untracked compose, bad tokens, managed keys in compose `.env`, missing `${VAR}` | Fail before mutation with actionable error. |
| `.worktrees/<slice-id>` not ignored | Stop before mutation with `.gitignore` instruction. |
| Main tree dirty beyond untracked spec/plan, or spec/plan already tracked | Stop and list dirty paths / rule; no worktree/stack/portproxy changes. |
| Helper missing, task unreachable, or sync fails | Fail closed before start (or roll back); print install/recovery command. |
| Compose up, health check, or portproxy sync fails | Tear down started resources, clear portproxy, roll back worktree/docs transfer; main restored to pre-start state. |
| Portproxy conflict with unowned rule or across owners | Fail closed; do not overwrite; report conflicting rule. |
| `session.move` unavailable/rejected or directory not confirmed | Start: automatic rollback (session returned to main first); active: guard blocks generation and points to resume/abort; worktree never removed before confirmation. |
| Merge conflict, dirty main, main moved, or integration branch changed | `slice close` refuses; worktree, branch, stack, and state stay intact. |
| Cleanup failure after merge or crash between phases | Phase/checkpoint persisted; `slice close` or `slice recover` resumes idempotently, detecting an already completed fast-forward merge. |
| Abort before PASS | No merge; apply `teardown.on_failed`; keep worktree/slice state as configured; session returns to main. |
| Abandoned unverified slice | `slice discard [--force]`: no merge, `down -v`, remove worktree/branch/records. |

## Acceptance Criteria

1. With no `.sowa/config.json` or with isolation disabled, all existing SOWA
   tests and contract checks pass, plugin behavior is unchanged, and no
   worktree, WSL, Podman, or `netsh` operation occurs.
2. Config loading accepts the documented schema, applies defaults, rejects
   unknown keys/invalid values, rejects `sandbox.enabled` without
   `worktree.enabled`, rejects reserved env keys and unknown template tokens,
   fails closed on missing `${VAR}`, and rejects a compose file that is
   missing, untracked, dirty in main, escapes the project root, references
   `LOOPBACK_IP` outside comments, contains `extends:`/`include:`, uses any
   non-exact/UDP token form, or whose base-directory `.env` defines managed
   keys. Slice ids canonicalize deterministically to lowercase safe form with
   long-name truncation + hash, and compose project names include the
   repository hash and are always passed with `-p`.
3. `slice start` fails with a listed dirty-path/rule report and zero
   filesystem/git/stack changes when any path outside the two untracked
   spec/plan files is staged, unstaged, or untracked (parsed with
   `--untracked-files=all -z`), when spec/plan are tracked at `HEAD`, or when
   `.worktrees/<slice-id>` is not ignored.
4. On success, spec and plan are committed only on the slice branch, main
   `git status --porcelain=v1 -z --untracked-files=all` is empty, and main
   `HEAD` stays at `integration_base_sha` until close. On any start failure
   including `session.move` failure or unconfirmed directory, rollback returns
   the session to main before removing the worktree, restores spec/plan
   untracked, and leaves no worktree, branch, stack, portproxy rules,
   allocation, docs backup, or state; interrupted rollback is resumable via
   `slice recover`.
5. `worktree.copy` enforces all four safety checks and copies files after
   worktree creation; failures roll back start.
6. With sandbox enabled, SOWA validates the compose contract, discovers every
   `${SOWA_HOST_PORT_<logical>:?...}` token, allocates globally unique ports
   and a `127.0.0.x` address per slice under the global allocation lock, runs
   `podman compose -p <project>` in WSL in the explicit env (no inherited
   `LOOPBACK_IP`, managed keys rejected in compose-dir `.env`), waits for the
   declared health service, and fails closed on non-zero compose or timeout.
7. Unrendered env templates only are persisted in state; rendering resolves
   `${VAR}` then `{ip}`/`{project}`, renders `LOOPBACK_IP`,
   `COMPOSE_PROJECT_NAME`, and declared values overriding inherited env, and
   `slice exec` streams output, runs in the worktree, supports `.exe` and
   `.cmd/.bat` on Windows, and returns the child's exit code unchanged.
8. The elevated helper installs via one UAC confirmation, runs sync without
   elevation, merges per-owner desired files without one project erasing
   another's rules, rejects duplicate endpoints across owners, adds/removes
   only ledger-owned rules targeting `127.0.0.1` on listen addresses
   `127.0.0.2..255`, maintains ownership write-ahead across partial `netsh`
   failures, refuses to overwrite unowned rules, takes the owner lock before
   writing desired state and holds it through the result, and uninstall
   removes owned rules or reports failure.
9. Plugin lifecycle tools require/return explicit slice ids and implement the
   durable phase matrix: start moves the session into the worktree and only
   becomes `active` after confirmation; mismatch at start auto-rolls back;
   active mismatch blocks generation; close/abort/discard return the session
   to main and never remove the worktree before confirmation; resume updates
   session binding after confirmation; guard behavior matches the phase table.
   Workflow rules and agent prompts contain the required isolation
   instructions; contract checks validate them.
10. `slice close` enforces initial structural preconditions (clean worktree and
    main, unchanged integration branch/base SHA, at least one commit beyond
    docs commit), detects an already completed fast-forward merge after a
    crash, records phases, is idempotent after partial cleanup failure, and
    for `volumes` removes stack/portproxy/worktree/branch/state after session
    return confirmation; for `containers`/`none` it retains worktree, branch,
    records, and stack state in `closed_pending_teardown` until explicit
    `slice teardown --volumes`; continuation retries skip initial-only
    preconditions and verify phase consistency.
11. `slice abort` never merges, applies `teardown.on_failed`, and respects the
    split records: `volumes` abort removes sandbox record/allocation but keeps
    slice record/worktree/branch so `resume` creates a fresh stack;
    `containers`/`none` keep allocation/volumes as configured; `slice resume`
    reuses or recreates allocation and moves the session; state lifetime
    follows volumes.
12. `slice discard [--force]` removes an unmerged active/aborted/closed-pending
    slice without merge, always destroying volumes/portproxy/allocation and
    returning the session to main first; dirty worktree requires `--force`.
    `slice recover` (and lifecycle reconciliation) resolves interrupted
    `starting`, `awaiting_session_move`, `rolling_back`, `closing_*`,
    `discarding`, and post-merge crash states without deleting worktrees still
    used by a session.
13. Automated unit tests cover config/token/compose validation, canonical ids,
    cleanliness/ignore/session-move gates and rollback, worktree/copy safety,
    compose env/global port allocation and lock ordering, env rendering/exec
    wrapper, split state/phase matrix/close phases/recovery/discard, helper
    protocol/validation/desired-merge, plugin tools and guard with mocked V2
    ctx, and workflow/agent contract tokens. Live WSL Podman/portproxy and
    elevated helper installation are verified manually on a suitable Windows
    host; unavailable prerequisites are reported `Not verified`, never `PASS`.

## What Is Left to the Builder

- Exact module split, command naming, and PowerShell helper implementation
  details consistent with existing SOWA style.
- ACL/task setup and permission testing on this Windows host, including
  non-elevated task trigger behavior.
- Live verification that OpenCode V2 tool registration, `session.move`,
  session-directory events/hooks, and the guard behave as documented; if not,
  fail closed before mutation rather than run agents in the wrong directory.
- Concrete unit-test stubbing strategy for Git, WSL, Podman, netsh, scheduled
  tasks, and session APIs; live integration checks remain explicit and gated.
