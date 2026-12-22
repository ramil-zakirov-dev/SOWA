# Stage Framing: Derived Compose for SOWA Sandbox Slices

- **Status:** Locked
- **Stage Goal:** SOWA analyzes the consumer's standard compose file at slice
  start, generates a deterministic per-slice derived compose file inside the
  slice worktree (remapping published TCP host ports to SOWA env tokens and
  project-scoping `container_name`), keeps it locally git-excluded, and uses it
  for the full slice lifecycle so the original compose remains standard and
  usable with plain `docker compose up`.

## 1. Slice Map, Balance & Waves

| Slice | Vertical Value | Touched Seams | Depends On | Wave |
| :--- | :--- | :--- | :--- | :--- |
| S1 | Standard compose starts a slice end-to-end via a generated derived file; worktree stays clean; start → health → close-volumes → rollback work without editing the original compose. | compose analyzer/transformer (`scripts/slice/compose.mjs`), `.env` preflight policy, derived path + local git exclude (`git.mjs`), sandbox argv (`sandbox.mjs`), start preflight/execute/rollback/close (`lifecycle.mjs`) | — | Wave 1 |
| S2 | Derived compose survives the full lifecycle: resume with port reallocation, abort, teardown, discard, closed-pending-teardown, crash recovery, and plugin/CLI paths, with idempotent derived-file/exclude cleanup. | lifecycle phase/checkpoint matrix, sandbox record/command on resume/teardown, git exclude cleanup, stale/missing derived-file reconciliation | S1 | Wave 2 |
| S3 | Consumer setup flow documents and guards automatic derivation; `sowa-config` stops requiring compose token migration and unnecessary `.env` cleanup. | `skills/sowa-config/{SKILL.md,references/*}`, `README.md`, `scripts/check-contracts.mjs`, skill/README contract tests | S1, S2 | Wave 3 |

- **Order Rationale:** S1 is the riskiest end-to-end seam (parser, worktree
  exclusion, compose command, and transactional start/rollback). S2 extends the
  same contract across every non-happy lifecycle phase and recovery path. S3
  locks consumer-facing documentation and contract guards only after runtime
  semantics are stable.

## 2. Cross-Slice Seams & Contracts

| Seam / Contract | Introduced By | Consumed By | Invariant / Fixed Contract |
| :--- | :--- | :--- | :--- |
| Compose derivation contract | S1 | S2, S3 | Pure fail-closed analysis/transform of the configured original compose. Logical port = original published TCP host port (1..65535, no ranges); derived output uses exact `${SOWA_HOST_PORT_<port>:?<message>}` tokens. Deterministic output; original compose is never modified; unsupported constructs fail with actionable, non-secret-leaking errors. |
| Derived path + local exclude | S1 | S2, S3 | Deterministic sibling path computed from `sandbox.compose_file`, inside the worktree, preserving the compose base directory. Path must not be tracked at HEAD or pre-existing as a user file. Exclude entry is installed before the file is written and keeps `git status --porcelain=v1 -z --untracked-files=all` empty in the worktree; neither file nor exclude machinery is ever committed. Cleanup is idempotent across rollback/close/discard/teardown. |
| Sandbox compose command | S1 | S2 | Every compose invocation (`up`, `ps`, `down`, `down -v`) uses `wsl ... --cd <worktree> -- env -u LOOPBACK_IP ... podman compose -p <project> -f <derivedRel>`; `-p` and explicit managed env unchanged. Port reallocation changes env values only, never derived content. |
| Lifecycle transaction state | S1 | S2 | Derived file is generated/checkpointed before stack start; if sandbox record is absent or stack was not started, rollback must not call `down` against a missing derived file. Resume re-analyzes current original compose, refreshes derived file deterministically, and fails closed with `COMPOSE_PORTS_MISMATCH` if logical ports differ from recorded `portMap`. Session-return ordering and worktree-cleanliness gates stay unchanged. |
| `.env` policy | S1 | S3 | `SOWA_HOST_PORT_*` remains rejected in compose-dir `.env`; `LOOPBACK_IP` and `COMPOSE_PROJECT_NAME` are rejected only when the original compose actually interpolates the corresponding variable, otherwise allowed. `sandbox.env` reserved keys in `.sowa/config.json` are untouched. |
| Skill/docs contract | S3 | — | `sowa-config` and README describe automatic derivation, supported subset, fail-closed errors, generated-file exclusion, and the decided `.env` policy. Compose token migration instructions are removed; existing required skill/README contract tokens remain intact unless deliberately revised with guard tests. |

## 3. One-Way Doors

- **D1: `.env` reserved-key policy** — *Chosen:* allow
  `LOOPBACK_IP`/`COMPOSE_PROJECT_NAME` keys in compose-dir `.env` unless the
  original compose actually interpolates them; always reject
  `SOWA_HOST_PORT_*` in `.env`. *Rejected:* keeping the blanket ban on all
  three keys; removing all restrictions. *Why:* podman-compose overlays `.env`
  over process env, so `SOWA_HOST_PORT_*` must stay rejected, while the other
  keys are harmless when not interpolated.
- **D2: Legacy tokenized compose** — *Chosen:* accept exact legacy
  `${SOWA_HOST_PORT_<port>:?<message>}` tokens in published host-port position
  and normalize them, rejecting malformed forms. *Rejected:* rejecting any
  SOWA tokens in the original compose. *Why:* preserves already configured
  projects and active slice records for resume/recover.
- **D3: Derived file location and exclude** — *Chosen:* deterministic sibling
  path in the worktree with a managed local exclude entry in the shared
  `<git-common-dir>/info/exclude` guarded by a repo-local lock. *Rejected:*
  per-worktree `core.excludesFile` via `extensions.worktreeConfig`; separate
  runtime directory. *Why:* preserves the compose base directory for relative
  paths and `.env`, avoids non-standard podman flags and local git config
  changes, and linked worktrees read the shared exclude.

## 4. Slice Boundaries & Non-Goals

- **S1:** In scope — fail-closed transformer for block-style services, short and
  long TCP port syntax, and `container_name` isolation with the slice compose
  project; rejection of anchors/aliases, flow-style, `extends:`/`include:`,
  UDP, port ranges, unsupported interpolation/forms; D1 `.env` policy; derived
  path/exclude; start preflight/execute/rollback and close(volumes) consuming
  the derived file; focused tests. **Do not touch** — remaining resume/abort/
  discard/teardown/recover matrix, `sowa-config` skill/docs, config schema,
  portproxy helper protocol. Defer to slice brainstorm — exact filename,
  scanner grammar details, error code names, exclude lock/cleanup mechanics.
- **S2:** In scope — full lifecycle/recovery integration for derived file and
  exclude: resume/port reallocation, abort modes, teardown, discard,
  closed-pending-teardown, crash recovery, plugin/CLI invocation paths,
  stale/missing derived-file handling, idempotent cleanup and checkpoint tests.
  **Do not touch** — parser support expansion beyond S1 bugfixes, docs/skills,
  config schema, portproxy helper. Defer to slice brainstorm — checkpoint field
  layout and recovery sequencing details.
- **S3:** In scope — update `skills/sowa-config` references and `README.md`,
  add/adjust contract guard tokens/forbidden phrases, update skill/README
  tests so token-migration instructions cannot return. **Do not touch** —
  runtime JS modules, `.sowa/config.json` schema, plugin tools. Defer to slice
  brainstorm — exact documentation wording and fixture tokens.
- **Stage Non-Goals:** general YAML 1.2 parsing; anchors/aliases/merge keys;
  flow-style; `extends`/`include`; multiple or override compose files; UDP,
  SCTP, port ranges, IPv6 host binding; Docker/non-WSL runtimes; rewriting
  fixed network/volume names beyond `container_name`; modifying the consumer's
  original compose on disk; changing `.sowa/config.json` schema, portproxy
  helper protocol, or `sandbox.env` reserved keys; automating elevated/host
  installation steps.

## 5. Seam Verification Hooks

- **After S1:** transformer unit matrix (block style, short/long TCP,
  `container_name`, all rejected constructs, D1/D2 policies) with no secret
  leakage; end-to-end lifecycle test proving original compose untouched,
  derived file written at sibling path, worktree `git status` empty, podman
  argv uses derived path and tokens, original `docker compose up` remains
  untouched, start/health/close/rollback cleanup passes.
- **After S2:** lifecycle matrix tests for resume with changed env port values
  (derived content unchanged), logical-port drift fails `COMPOSE_PORTS_MISMATCH`,
  abort/teardown/discard/recover and interrupted cleanup idempotently remove or
  preserve derived file/exclude with worktree cleanliness gates held; plugin/CLI
  paths pass; `npm run check` and `npm test` pass.
- **After S3:** contract guard rejects old token-migration/reserved-key
  instructions and retains required tokens; README/skill tests pass; runtime
  tests unchanged; `npm run check` and `npm test` pass.
- **Conflict Handling:** Any mid-slice mismatch in derived path/exclude or
  `.env` semantics stops work and escalates to the owner; no automatic
  re-invocation of `stage-framer`.

## 6. Revision Log

- `2026-12-21` — Initial stage framing; pending D1–D3.
- `2026-12-21` — Owner approved D1=A, D2=A, D3=A and the slice map; framing locked.
