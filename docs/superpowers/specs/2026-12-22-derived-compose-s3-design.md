# Derived Compose S3: Consumer Setup Documentation and Contract Guards Design

## Context and Intent

Stage framing: `docs/superpowers/stages/2026-12-21-derived-compose-framing.md`
(locked; D1=A, D2=A, D3=A). S1 and S2 are implemented and verified: SOWA
analyzes the consumer's standard compose file, generates a deterministic
sibling derived file inside the slice worktree, keeps it locally git-excluded,
and uses it across the full slice lifecycle without modifying the original
compose file.

The consumer-facing setup flow still documents the old contract:
`skills/sowa-config/SKILL.md`, `references/assessment.md`,
`references/schema.md`, and `README.md` require rewriting published host ports
as `${SOWA_HOST_PORT_<port>:?<message>}` tokens and removing `LOOPBACK_IP`,
`COMPOSE_PROJECT_NAME`, and `SOWA_HOST_PORT_*` keys from the compose-directory
`.env`. That contradicts the implemented D1/D2/D3 behavior and makes the skill
propose unnecessary or incorrect repository changes.

S3 updates only consumer documentation and contract guards. Runtime modules,
`.sowa/config.json` schema, plugin tools, and runtime behavior stay unchanged.

## Goals

- Document automatic compose derivation in `skills/sowa-config/SKILL.md`,
  `references/assessment.md`, `references/schema.md`, and `README.md`:
  standard compose input, supported subset, legacy exact token acceptance,
  deterministic sibling derived path, local git exclusion, lifecycle
  preservation/cleanup, and fail-closed errors.
- Document the decided `.env` policy accurately: always reject
  `SOWA_HOST_PORT_*` in compose-directory `.env`; reject `COMPOSE_PROJECT_NAME`
  only when the original compose interpolates it; always allow `LOOPBACK_IP`
  in compose-directory `.env`. Keep `sandbox.env` reserved keys in
  `.sowa/config.json` unchanged and clearly distinguish them from the
  compose-directory `.env`.
- Remove token-migration instructions and blanket reserved-`.env` cleanup from
  the skill and README.
- Extend contract guards so old token-migration/reserved-key instructions
  cannot return and key derivation/error/exclusion/policy tokens stay present,
  while preserving all existing required skill/README contract tokens.
- Keep all runtime tests unchanged and pass `npm run check`, `npm test`, and
  `git diff --check`.

## Non-Goals

- Changes to runtime JavaScript modules (`scripts/slice/*`, `index.js`, plugin
  tools, CLI dispatch, `slice exec`), `.sowa/config.json` schema, portproxy
  helper protocol, or stage framing.
- Parser/transformer feature expansion or lifecycle behavior changes.
- Changes to runtime tests (slice, compaction, commands, plugin, config, and
  skill loading tests); only skill/README contract tests are in scope.
- Live WSL Podman, portproxy, session-move, or OpenCode V2 host verification.

## Constraints and Verified Facts

- SOWA is pure ESM JavaScript with zero runtime dependencies; Node.js `>=20`;
  permanent checks are `npm run check` and `npm test` (`AGENTS.md`).
- Stage framing S3 scope: update `skills/sowa-config/{SKILL.md,references/*}`
  and `README.md`, add/adjust contract guard tokens/forbidden phrases, update
  skill/README tests so token-migration instructions cannot return. Do not
  touch runtime JS modules, config schema, or plugin tools.
- Stage seam contract: `sowa-config` and README describe automatic derivation,
  supported subset, fail-closed errors, generated-file exclusion, and the
  decided `.env` policy; compose token migration instructions are removed;
  existing required skill/README contract tokens remain intact unless
  deliberately revised with guard tests.
- Implemented runtime facts S3 must document accurately:
  - Derived path is the deterministic sibling `.sowa-compose.generated.yml` in
    the configured compose file's directory inside the slice worktree; the
    original compose is never modified and remains usable with plain
    `docker compose up`.
  - Derived output uses exact
    `${SOWA_HOST_PORT_<logicalPort>:?<message>}` tokens for published TCP host
    ports and a project-scoped literal `container_name`; port reallocation
    changes managed env values only, never derived content.
  - SOWA manages local exclusion in shared `<git-common-dir>/info/exclude`
    under a repo-local lock; the derived file and exclude machinery are never
    committed. The derived file/exclude are preserved while the worktree
    exists. When the worktree is removed (rollback, close volumes, discard,
    closed-pending teardown volumes), the derived file is removed with the
    worktree and the managed exclude entry is removed only when no other slice
    or sandbox record references the same normalized derived path; shared
    exclude entries are preserved.
  - When derivation is needed (`sandboxRecord.derivedComposeFile` is present or
    `validateCompose` reports `requiresDerivation: true`), resume and
    non-resume lifecycle operations refresh/regenerate a missing or stale
    derived file and repair a lost exclude entry; logical-port drift fails
    closed with `COMPOSE_PORTS_MISMATCH`; invalid/missing original compose
    fails closed instead of using a stale derived file. Legacy tokenized compose
    without a sandbox derived record (including literal `container_name`) keeps
    using the original compose path, creates no derived file/exclude/record
    state, and does not call `deriveCompose`.
  - Supported standard compose subset: block-style compose with a top-level
    `services:` mapping; short and long TCP port syntax with numeric host and
    container ports `1..65535`; optional `127.0.0.1`/`0.0.0.0` host IP
    (normalized to `127.0.0.1`); optional `/tcp`; literal unique
    `container_name` matching `^[A-Za-z0-9][A-Za-z0-9_.-]*$` without
    interpolation. The derived `<projectName>-<value>` container name must be
    `<= 255` characters. Unsupported constructs fail closed:
    anchors/aliases/merge keys, flow-style for services/ports/container_name,
    tab indentation in structural lines (tabs inside block-scalar bodies are
    scalar content), multi-document markers, `extends:`/`include:`,
    `LOOPBACK_IP` outside comments, UDP/SCTP or non-TCP protocols, port ranges,
    ephemeral/container-only ports, dynamic port interpolation, unsupported host
    IPs/IPv6, malformed/out-of-position `SOWA_HOST_PORT` references, and
    invalid/duplicate/too-long `container_name`.
  - Exact legacy `${SOWA_HOST_PORT_<port>:?<message>}` tokens are accepted
    only in published host-port position and normalized; the message may not
    contain quotes, backslashes, braces, dollar signs, or control characters.
    Malformed or out-of-position forms fail closed.
  - D1 `.env` policy: `SOWA_HOST_PORT_*` is always rejected with
    `COMPOSE_DOTENV_MANAGED_KEY`; `COMPOSE_PROJECT_NAME` is rejected only when
    the original compose interpolates it outside comments (including
    block-scalar content; `$$` escaping does not count); `LOOPBACK_IP` is
    allowed in `.env` always, while the original compose still cannot
    reference `LOOPBACK_IP` outside comments (`COMPOSE_LOOPBACK_IP`).
  - Consumer-visible fail-closed errors are mapped accurately:
    - file/path: `COMPOSE_PATH_INVALID`, `COMPOSE_FILE_MISSING`,
      `COMPOSE_READ_FAILED`, `COMPOSE_NOT_TRACKED`;
    - unsupported compose: `COMPOSE_UNSUPPORTED_KEY`, `COMPOSE_LOOPBACK_IP`,
      `COMPOSE_UNSUPPORTED_SYNTAX`, `COMPOSE_UNSUPPORTED_PORT`,
      `COMPOSE_UDP_UNSUPPORTED`, `COMPOSE_INVALID_CONTAINER_NAME`;
    - legacy tokens: `COMPOSE_INVALID_TOKEN` for malformed/non-exact/
      out-of-position forms (including legacy port `0`, leading zeros, or more
      than five digits), `COMPOSE_PORT_RANGE` only for an exact legacy token
      whose numeric value is outside `1..65535`; standard numeric ports outside
      `1..65535` report `COMPOSE_UNSUPPORTED_PORT`;
    - compose-directory `.env`: `COMPOSE_DOTENV_MANAGED_KEY`,
      `COMPOSE_DOTENV_READ_FAILED`;
    - derived lifecycle: `COMPOSE_PORTS_MISMATCH`,
      `COMPOSE_DERIVED_PATH_CONFLICT`, `COMPOSE_DERIVED_REGENERATION_FAILED`,
      `COMPOSE_DERIVED_WRITE_FAILED`, `COMPOSE_DERIVED_NOT_IGNORED`,
      `GIT_LOCAL_EXCLUDE_FAILED`.
  - `sandbox.env` reserved keys `LOOPBACK_IP` and `COMPOSE_PROJECT_NAME` in
    `.sowa/config.json` remain unchanged; that schema rule is separate from the
    compose-directory `.env` policy.
- Current contract guard (`scripts/check-contracts.mjs`) exports
  `SKILL_REQUIRED_TOKENS`, `SKILL_REFERENCE_REQUIRED_TOKENS`, and
  `SKILL_FORBIDDEN_PHRASES`; `tests/skills/contracts.test.mjs` verifies missing
  skill/reference tokens, forbidden phrases, whitespace-normalized matching,
  and README contract tokens. Existing required tokens must remain intact.
- `docs/` stays untracked; task commits include only files listed per task;
  code comments never cite specs/plans/docs/ADRs/checklists.

## Approaches Considered

- **Minimal wording replacement (rejected):** replace only the old sentences
  with a short automatic-derivation note. Cheapest, but does not satisfy the
  stage seam requiring supported subset, fail-closed errors, generated-file
  exclusion, and `.env` policy, and leaves drift risk across skill and README.
- **Centralize in existing references plus guarded summaries (chosen):**
  `references/schema.md` is the authoritative consumer contract for compose
  derivation and `.env` policy; `references/assessment.md` carries the
  operational checklist, target, gap classification, proposal, validation, and
  write protocol; `SKILL.md` carries top-level hard rules and workflow; README
  carries a concise consumer-facing summary. Existing references stay in place,
  no new reference file is added, and contract guards cover skill/reference
  tokens and forbidden phrases plus README contract tests.
- **Add a new `references/compose.md` (rejected):** clean separation, but adds
  a new skill reference surface and link checks while `references/schema.md`
  already owns the Sandbox and Compose File contract.

## Design

### 1. Documentation ownership and structure

- `skills/sowa-config/references/schema.md` — authoritative consumer contract
  for the compose file, automatic derivation, derived path/exclusion/lifecycle,
  fail-closed errors, and compose-directory `.env` policy. Keep `.sowa/config.json`
  schema and `sandbox.env` rules unchanged, with an explicit note that
  `sandbox.env` reserved keys are separate from the compose-directory `.env`
  policy.
- `skills/sowa-config/references/assessment.md` — read-only assessment
  checklist, full-enablement target, gap classification, proposal format,
  validation handling, and write protocol updated to assess supported standard
  compose files and the D1 `.env` policy without proposing token migration or
  unnecessary `.env` cleanup.
- `skills/sowa-config/SKILL.md` — top-level rules and workflow updated to state
  automatic compose derivation and the exact `.env` edit policy, with pointers
  to the references.
- `README.md` — consumer-facing summary of automatic derivation, supported
  subset, fail-closed errors, generated-file exclusion, and `.env` policy in
  the Slice Isolation section, plus corrected enablement-path and
  `config validate` wording.
- No new reference file; all existing required skill/README tokens remain.

### 2. Required documentation content

#### `skills/sowa-config/SKILL.md`

- State that compose files remain standard and SOWA performs automatic compose
  derivation: a deterministic sibling `.sowa-compose.generated.yml` is generated
  in the slice worktree, locally git-excluded, and used for the slice lifecycle;
  the original compose is not modified, and the derived file and exclude
  machinery are never committed.
- State that the skill must not rewrite standard compose host ports into SOWA
  tokens and must assess the compose file against the supported compose subset
  and legacy token acceptance described in `references/schema.md`. Unsupported
  compose constructs, derived-path conflicts, port drift, and derivation
  failures fail closed with actionable errors (details in
  `references/schema.md`).
- Replace blanket reserved-`.env` cleanup rules with the exact D1 policy:
  - never stage or commit `.env` or other secret-bearing files; edits to
    compose-directory `.env` remain uncommitted follow-ups;
  - edit compose-directory `.env` only to remove `SOWA_HOST_PORT_*` keys
    (always rejected) or `COMPOSE_PROJECT_NAME` when the original compose
    actually interpolates it;
  - never require removing `LOOPBACK_IP` or an unused `COMPOSE_PROJECT_NAME`
    from compose-directory `.env`;
  - never print secret values.
- Update workflow assessment to inspect compose candidates for the supported
  compose subset, legacy token acceptance, derived-path conflicts, and the D1
  compose-directory `.env` policy instead of token shape and blanket reserved
  keys.
- Update the `config validate` caveat to list slice-start preconditions such as
  tracked files, supported compose subset, derived-path conflicts, `.env`
  policy, `.gitignore`, clean tree, and portproxy helper.
- Keep the existing full-enablement, enablement-spec, confirmation, validation,
  `CONFIG_MISSING_ENV`, shell-timeout, and reference pointers unchanged.

#### `skills/sowa-config/references/assessment.md`

- Compose files checklist:
  - verify the configured/candidate compose path resolves inside the
    repository root to an existing regular file and is tracked at HEAD before
    slice start (`COMPOSE_NOT_TRACKED` when not);
  - assess against the supported compose subset (block style, top-level
    `services:`, short/long TCP port syntax, literal unique `container_name`,
    unsupported constructs listed above);
  - verify the deterministic sibling `.sowa-compose.generated.yml` path is not
    the compose file itself, not in `worktree.copy`, not tracked, and not a
    pre-existing user file (`COMPOSE_DERIVED_PATH_CONFLICT`); no manual
    `.gitignore` entry is needed because SOWA manages local exclusion in shared
    `<git-common-dir>/info/exclude`;
  - document that exact legacy `${SOWA_HOST_PORT_<port>:?<message>}` tokens are
    accepted only in published host-port position and normalized, so existing
    tokenized projects do not need migration;
  - inspect compose-directory `.env` for D1 violations only:
    `SOWA_HOST_PORT_*` always rejected (`COMPOSE_DOTENV_MANAGED_KEY`),
    `COMPOSE_PROJECT_NAME` rejected only when the original compose interpolates
    it, and `LOOPBACK_IP` allowed always.
- Compose seeds section remains unchanged in intent: derive supported compose
  remediation only from existing project facts or owner-supplied services; never
  invent services/images/ports or create a dummy compose file.
- Full-enablement target sandbox paragraph:
  - keep the target `sandbox.enabled: true` on Windows even when WSL Podman,
    portproxy helper, or `${VAR}` values are missing; those remain external
    prerequisites and never disable the sandbox;
  - replace tokenized-compose compliance with the supported standard compose
    subset and automatic derivation; a non-compliant compose file is a
    repository-change gap with concrete remediation from project facts;
  - state that no manual compose rewriting is required, the derived file is
    generated automatically and never committed, and compose-directory `.env`
    remediation follows D1;
  - keep the no-compose/no-seed owner question and non-Windows limitation rules
    unchanged.
- Gap classification, proposal format, validation handling, and write protocol:
  - replace compliant-compose/reserved-`.env` wording with supported compose
    file and rejected compose-directory `.env` keys;
  - `Validation cannot check slice-start preconditions` lists tracked status,
    `.gitignore`, clean tree, compose supported subset, derived-path conflicts,
    compose-directory `.env` policy, and portproxy helper status;
  - apply agreed changes may create/update a supported standard compose file,
    remove only rejected compose-directory `.env` keys under D1, and write the
    enablement spec; never add `.sowa-compose.generated.yml` or local exclude
    machinery to a commit plan;
  - `.env` edits are limited to removing `SOWA_HOST_PORT_*` always and
    `COMPOSE_PROJECT_NAME` only when the original compose interpolates it;
    never remove `LOOPBACK_IP` or unused `COMPOSE_PROJECT_NAME`; never print
    secret values; `.env` is never staged or committed;
  - non-git baseline commit list remains config, compose, `.gitignore`, and
    enablement spec; generated derived file and local exclude machinery are not
    committed.

#### `skills/sowa-config/references/schema.md`

- Keep `.sowa/config.json` schema, `sandbox.env` rules, compaction, execution,
  shell-timeout, and examples unchanged. Add a note near `sandbox.env` rules
  that the `LOOPBACK_IP`/`COMPOSE_PROJECT_NAME` reserved keys there belong to
  `.sowa/config.json` and are distinct from the compose-directory `.env`
  policy.
- Update Validation Scope: `config validate` checks only configuration JSON,
  schema/cross-field rules, and sandbox `${VAR}` availability; it does not check
  slice-start preconditions such as git tracking, `.gitignore`, clean tree,
  compose file existence/supported subset, derived-path conflicts,
  compose-directory `.env` policy, or portproxy helper status.
- Rewrite `### Sandbox and Compose File`:
  - `sandbox.compose_file` resolves inside the repository root to an existing
    regular file and must be tracked at HEAD before slice start
    (`COMPOSE_NOT_TRACKED`).
  - Original compose remains standard; SOWA automatic compose derivation
    analyzes it at slice start and lifecycle operations and writes a
    deterministic sibling `.sowa-compose.generated.yml` in the slice worktree.
    The original compose is never modified and remains usable with plain
    `docker compose up`.
  - Derived output: published TCP host ports become exact
    `${SOWA_HOST_PORT_<logicalPort>:?<message>}` tokens; standard ports use
    `SOWA host port <logicalPort>` as message, legacy tokens preserve their
    message; literal `container_name` becomes `<projectName>-<value>`; output
    is deterministic LF with `# Generated by SOWA; do not edit.` header.
    Managed env values change on port reallocation; derived content stays
    unchanged.
  - Local exclusion and lifecycle: SOWA manages a local exclude entry in shared
    `<git-common-dir>/info/exclude` under a repo-local lock so the worktree stays
    clean; derived file and exclude machinery are never committed. They are
    preserved while the worktree exists. When the worktree is removed on
    rollback, close volumes, discard, or closed-pending teardown volumes, the
    derived file is removed with the worktree and the exclude entry is removed
    only when no other slice/sandbox record references the same normalized
    derived path. When derivation is needed (`sandboxRecord.derivedComposeFile`
    present or `requiresDerivation: true`), resume and lifecycle operations
    refresh/regenerate missing or stale derived files and repair a lost exclude
    entry; logical-port drift fails closed with `COMPOSE_PORTS_MISMATCH`;
    invalid/missing original compose fails closed instead of using a stale
    derived file. Legacy tokenized compose without a sandbox derived record
    (including literal `container_name`) keeps using the original compose path
    and creates no derived/exclude/record state.
  - Supported compose subset: block-style compose with top-level `services:`
    mapping; short and long TCP port syntax; numeric host/container ports
    `1..65535`; optional `127.0.0.1`/`0.0.0.0` host IP normalized to
    `127.0.0.1`; optional `/tcp`; literal unique `container_name` matching
    `^[A-Za-z0-9][A-Za-z0-9_.-]*$` without interpolation; derived
    `<projectName>-<value>` name `<= 255` characters. Unsupported constructs:
    anchors/aliases/merge keys, flow-style for services/ports/container_name,
    tab indentation in structural lines (tabs inside block-scalar bodies are
    scalar content), multi-document markers, `extends:` and `include:`,
    `LOOPBACK_IP` outside comments (including block-scalar content),
    UDP/SCTP/non-TCP protocols, port ranges, ephemeral/container-only ports,
    dynamic port interpolation, unsupported host IPs/IPv6, malformed or
    out-of-position `SOWA_HOST_PORT` references, invalid/duplicate/too-long
    `container_name`.
  - Legacy exact `${SOWA_HOST_PORT_<port>:?<message>}` tokens are accepted only
    in published host-port position and normalized; messages cannot contain
    quotes, backslashes, braces, dollar signs, or control characters; malformed
    or out-of-position forms fail closed.
  - Fail-closed error table/list covering all consumer-visible compose/lifecycle
    codes with accurate mapping (internal `COMPOSE_INVALID_ARGS` and
    `COMPOSE_INVALID_RESULT` are not consumer-facing and may be omitted):
    - file/path: `COMPOSE_PATH_INVALID`, `COMPOSE_FILE_MISSING`,
      `COMPOSE_READ_FAILED`, `COMPOSE_NOT_TRACKED`;
    - unsupported compose: `COMPOSE_UNSUPPORTED_KEY`, `COMPOSE_LOOPBACK_IP`,
      `COMPOSE_UNSUPPORTED_SYNTAX`, `COMPOSE_UNSUPPORTED_PORT`,
      `COMPOSE_UDP_UNSUPPORTED`, `COMPOSE_INVALID_CONTAINER_NAME`;
    - legacy tokens: `COMPOSE_INVALID_TOKEN` for malformed/non-exact/
      out-of-position forms (including legacy port `0`, leading zeros, or more
      than five digits), `COMPOSE_PORT_RANGE` only for an exact legacy token
      whose numeric value is outside `1..65535`; standard numeric ports outside
      `1..65535` report `COMPOSE_UNSUPPORTED_PORT`;
    - compose-directory `.env`: `COMPOSE_DOTENV_MANAGED_KEY`,
      `COMPOSE_DOTENV_READ_FAILED`;
    - derived lifecycle: `COMPOSE_PORTS_MISMATCH`,
      `COMPOSE_DERIVED_PATH_CONFLICT`, `COMPOSE_DERIVED_REGENERATION_FAILED`,
      `COMPOSE_DERIVED_WRITE_FAILED`, `COMPOSE_DERIVED_NOT_IGNORED`,
      `GIT_LOCAL_EXCLUDE_FAILED`.
  - Compose-directory `.env` policy (D1): always reject `SOWA_HOST_PORT_*`
    (`COMPOSE_DOTENV_MANAGED_KEY`); reject `COMPOSE_PROJECT_NAME` only when the
    original compose interpolates it outside comments (including block-scalar
    content; `$$` escaping does not count); allow `LOOPBACK_IP` always, while
    the original compose still cannot reference it outside comments
    (`COMPOSE_LOOPBACK_IP`).
  - Keep `${VAR}` environment availability (`CONFIG_MISSING_ENV`) and
    portproxy helper prerequisites unchanged.

#### `README.md`

- In the `sowa-config` section enablement-path example, replace compliant
  compose/reserved-`.env` removal examples with a supported standard compose
  file and remediation of rejected compose-directory `.env` keys; state that
  SOWA derives compose automatically and no manual compose rewriting or removal
  of allowed `.env` keys is required.
- In Slice Isolation, rewrite the WSL Podman sandbox bullet to describe
  automatic compose derivation, deterministic sibling
  `.sowa-compose.generated.yml`, local shared `info/exclude`, original compose
  untouched, port allocation/project scoping, lifecycle preserve/remove
  behavior, and reference-counted shared exclude cleanup.
- Add a concise `Compose Derivation and .env Policy` subsection covering:
  - supported compose subset and rejected constructs, including derived
    container-name length and legacy token message constraints;
  - exact legacy `${SOWA_HOST_PORT_<port>:?<message>}` token acceptance in
    published host-port position and normalization, plus legacy tokenized
    compose without a sandbox derived record continuing on the original compose
    path;
  - fail-closed error examples (`COMPOSE_UNSUPPORTED_SYNTAX`,
    `COMPOSE_UNSUPPORTED_PORT`, `COMPOSE_DOTENV_MANAGED_KEY`,
    `COMPOSE_PORTS_MISMATCH`, `COMPOSE_DERIVED_PATH_CONFLICT`,
    `COMPOSE_DERIVED_REGENERATION_FAILED`, `COMPOSE_DERIVED_WRITE_FAILED`,
    `COMPOSE_DERIVED_NOT_IGNORED`, `GIT_LOCAL_EXCLUDE_FAILED`) and pointer to
    `skills/sowa-config/references/schema.md` for the complete contract;
  - generated-file exclusion (`info/exclude`, never committed, no manual
    `.gitignore` entry required), reference-counted shared exclude cleanup, and
    preserve/remove lifecycle;
  - D1 `.env` policy with `SOWA_HOST_PORT_*`, `COMPOSE_PROJECT_NAME`, and
    `LOOPBACK_IP`, noting `sandbox.env` reserved keys are unchanged.
- Update the `config validate` caveat from compose port tokens to compose
  supported subset, derived-path conflicts, and compose-directory `.env`
  policy.
- Preserve all existing README contract tokens, live-host caveats, and
  unrelated sections.

### 3. Contract guard and tests

#### `scripts/check-contracts.mjs`

- Preserve all existing `SKILL_REQUIRED_TOKENS` and
  `SKILL_REFERENCE_REQUIRED_TOKENS`; append:
  - `SKILL_REQUIRED_TOKENS`: `automatic compose derivation`,
    `supported compose subset`, `.sowa-compose.generated.yml`, `fail closed`,
    `original compose`, `never committed`, `SOWA_HOST_PORT_*`,
    `COMPOSE_PROJECT_NAME`, `LOOPBACK_IP`.
  - `references/schema.md`: `automatic compose derivation`,
    `supported compose subset`, `.sowa-compose.generated.yml`, `info/exclude`,
    `container_name`, `original compose`, `never committed`,
    `SOWA_HOST_PORT_*`, `COMPOSE_PROJECT_NAME`, `LOOPBACK_IP`,
    `COMPOSE_PATH_INVALID`, `COMPOSE_FILE_MISSING`, `COMPOSE_READ_FAILED`,
    `COMPOSE_NOT_TRACKED`, `COMPOSE_UNSUPPORTED_KEY`, `COMPOSE_LOOPBACK_IP`,
    `COMPOSE_UNSUPPORTED_SYNTAX`, `COMPOSE_UNSUPPORTED_PORT`,
    `COMPOSE_UDP_UNSUPPORTED`, `COMPOSE_INVALID_TOKEN`, `COMPOSE_PORT_RANGE`,
    `COMPOSE_INVALID_CONTAINER_NAME`, `COMPOSE_DOTENV_MANAGED_KEY`,
    `COMPOSE_DOTENV_READ_FAILED`, `COMPOSE_PORTS_MISMATCH`,
    `COMPOSE_DERIVED_PATH_CONFLICT`, `COMPOSE_DERIVED_REGENERATION_FAILED`,
    `COMPOSE_DERIVED_WRITE_FAILED`, `COMPOSE_DERIVED_NOT_IGNORED`,
    `GIT_LOCAL_EXCLUDE_FAILED`.
  - `references/assessment.md`: `automatic compose derivation`,
    `supported compose subset`, `.sowa-compose.generated.yml`, `info/exclude`,
    `original compose`, `never committed`, `SOWA_HOST_PORT_*`,
    `COMPOSE_PROJECT_NAME`, `LOOPBACK_IP`, `COMPOSE_DOTENV_MANAGED_KEY`,
    `COMPOSE_DERIVED_PATH_CONFLICT`.
- Add an exported `COMPOSE_DOC_FORBIDDEN_PHRASES` list and append it to
  `SKILL_FORBIDDEN_PHRASES` for `SKILL.md`, `references/schema.md`, and
  `references/assessment.md`, preserving existing conservative phrases.
  Matching remains whitespace-normalized and becomes case-insensitive. Use
  specific old-instruction phrases instead of bare substrings so negative
  disclaimers and legitimate error descriptions are not rejected, including:
  `reserved .env`, ``reserved `.env` ``, `remove reserved`,
  `removal of reserved`, `host ports must be published as exact TCP tokens`,
  `TCP host ports use exact`, `UDP port lines using SOWA host-port tokens`,
  `no UDP host-port tokens`, `UDP lines with SOWA host-port tokens`,
  `publishes host ports as`, `preconditions such as tracked files, compose tokens`,
  `compose port tokens`, `compose files and tokens`, `migrate compose tokens`,
  `migrate host ports`, `rewrite host ports as SOWA tokens`,
  `rewrite host ports into SOWA tokens`, `no reserved keys in an adjacent`,
  and ``must not declare `LOOPBACK_IP` ``. Do not forbid bare `token migration`
  or bare `host-port tokens`/`compose tokens`; consumer docs may state that no
  manual compose rewriting or migration is required.
- Keep the existing whitespace-normalized matching and reference placeholder
  checks unchanged.

#### `tests/skills/contracts.test.mjs`

- Existing token/forbidden-phrase fixture tests automatically cover every new
  skill/reference token and forbidden phrase; keep them and verify they pass.
- Extend the README contract test's required token list with:
  `automatic compose derivation`, `supported compose subset`,
  `.sowa-compose.generated.yml`, `info/exclude`, `original compose`,
  `never committed`, `container_name`, `SOWA_HOST_PORT_*`,
  `COMPOSE_PROJECT_NAME`, `LOOPBACK_IP`, `fail closed`,
  `COMPOSE_UNSUPPORTED_SYNTAX`, `COMPOSE_UNSUPPORTED_PORT`,
  `COMPOSE_DOTENV_MANAGED_KEY`, `COMPOSE_PORTS_MISMATCH`,
  `COMPOSE_DERIVED_PATH_CONFLICT`, `COMPOSE_DERIVED_REGENERATION_FAILED`,
  `COMPOSE_DERIVED_WRITE_FAILED`, `COMPOSE_DERIVED_NOT_IGNORED`,
  `GIT_LOCAL_EXCLUDE_FAILED`.
- Add a README forbidden-phrase test that normalizes whitespace and matches
  case-insensitively, asserting `README.md` contains none of
  `COMPOSE_DOC_FORBIDDEN_PHRASES`.
- Add a skill forbidden-phrase test case proving case-insensitive and
  whitespace-normalized matching rejects a capitalized/wrapped old instruction.
- Keep all existing skill and README required tokens and tests intact.

#### Runtime tests and scope

- No runtime JS modules, config schema, plugin tools, or runtime tests are
  changed.
- `npm run check` and `npm test` must pass; `git diff --check` must be clean.
- Live WSL Podman/portproxy/session-move behavior remains `Not verified`.

## Failure Handling Summary

| Situation | Behavior |
|---|---|
| Old token-migration or blanket reserved-`.env` phrase reintroduced in a skill/reference file | `npm run check` fails with `forbidden phrase` naming the file and phrase. |
| Required derivation/error/exclusion/policy token removed from a skill/reference file | `npm run check` fails with `missing required token` naming the file and token. |
| Old phrase reintroduced in `README.md` | `npm test` README guard fails on the forbidden phrase. |
| Required README token removed | `npm test` README contract test fails on the missing token. |
| Runtime behavior unchanged | Existing runtime tests remain untouched and must pass. |

## Acceptance Criteria

1. `skills/sowa-config/SKILL.md`, `references/assessment.md`,
   `references/schema.md`, and `README.md` no longer require manual compose
   token rewriting or the old blanket cleanup of `LOOPBACK_IP`,
   `COMPOSE_PROJECT_NAME`, and `SOWA_HOST_PORT_*` from compose-directory
   `.env`; the D1 policy still always rejects `SOWA_HOST_PORT_*` and
   conditionally rejects `COMPOSE_PROJECT_NAME` when interpolated.
2. The `sowa-config` skill and `README.md` describe automatic compose
   derivation, the supported standard compose subset, accurate fail-closed
   errors, generated-file exclusion in shared `<git-common-dir>/info/exclude`,
   and the decided D1 compose-directory `.env` policy; `schema.md` and
   `README.md` also cover legacy exact token acceptance, the legacy
   no-derived-record path, reference-counted shared exclude cleanup, and
   preserve/remove lifecycle.
3. `sandbox.env` reserved keys in `.sowa/config.json` remain documented as
   unchanged and clearly distinct from the compose-directory `.env` policy.
4. `scripts/check-contracts.mjs` retains all existing required tokens, adds
   new skill/reference required tokens and forbidden phrases, and rejects old
   token-migration/reserved-key instructions in skill and reference files.
5. `tests/skills/contracts.test.mjs` covers the new required tokens and
   forbidden phrases, including a README guard against old instructions;
   existing skill/README contract tests continue to pass.
6. No runtime JavaScript modules, `.sowa/config.json` schema, plugin tools, or
   runtime tests are changed; `npm run check`, `npm test`, and
   `git diff --check` pass; live WSL Podman/portproxy/session-move behavior
   remains `Not verified`.
