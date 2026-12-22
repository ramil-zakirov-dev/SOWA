# Sandbox Pre-Start Hook and Mutable Image Policy Design (S2)

## Context and Intent

Slice sandboxes currently call `podman compose ... up -d` without running any
project build step and without checking what container image each service will
use. A compose service that references a mutable prebuilt image such as
`image: akbars-ocr:latest` and has no hook can silently start an old local image
from an earlier build. The stack looks healthy and slice e2e checks run against
stale code.

The intent of S2 is to make slice start and S1's resume-restart path either run
a configured pre-start hook from the slice worktree or fail/warn loudly when a
service uses an unpinned mutable image without an actual build step.

## Goals

- Add strict, documented, snapshot-persisted sandbox configuration for a single
  pre-start hook and an explicit mutable-image opt-in, with backwards-compatible
  defaults for existing records.
- Extract `image:` and `build:` service metadata in the compose analyzer while
  preserving the existing deterministic derived compose output.
- Evaluate the image policy on the effective compose inside `startSandbox`
  before the hook or any stack-mutating command:
  - fail closed for `:latest`, untagged, and unclassifiable image expressions
    unless a pre-start hook, digest pin, or explicit opt-in is configured;
  - emit actionable warnings for other mutable tags without a pre-start hook or
    digest pin;
  - never treat a bare compose `build:` key as an executed build step because
    SOWA does not run `--build`.
- Run the configured pre-start hook in the slice worktree through WSL before
  compose commands; non-zero fails closed before stack mutation.
- After a successful hook, recreate stale containers deterministically by
  running compose `down` (without `-v`) before `up -d`, so a rebuilt same-tag
  image is not hidden behind an existing container.
- Surface image-policy warnings to CLI and plugin-tool callers without
  persisting warnings into slice or sandbox state.
- Update schema documentation, README, skill assessment guidance, and contract
  guards together with tests.

## Non-Goals

- No changes to S1 probe semantics, resume live-stack preservation, persisted
  `starting/running/stopped/destroyed` vocabulary, `slice status`, close,
  abort, teardown, discard, or recover behavior.
- No per-slice image tag or digest pinning, image freshness metadata/labels, or
  automatic `podman compose --build` support.
- No general YAML parser, new YAML constructs, or new compose derivation
  transformations beyond metadata extraction.
- No hook timeout, retries/backoff, hook output streaming, or multiple hooks.
- No new rollback state machine, pre-mutation markers, or special rollback
  skipping; existing lifecycle rollback cleanup behavior is preserved.
- No host-shell hook option, Docker/non-WSL runtime, or forwarding of host or
  rendered `sandbox.env` variables into WSL.
- No portproxy protocol changes, plugin tool schema redesign, or new runtime
  dependencies.
- No changes to `AGENTS.md`, permanent checks, or live WSL/Podman verification
  in automated tests.

## Constraints and Verified Facts

- Stage framing decisions D1=A, D2=A, D3=B apply with the owner-approved D3
  tightening: bare `build:` is not an executed build step.
- `startSandbox` in `scripts/slice/sandbox.mjs` is the shared path for
  `slice start` (`scripts/slice/lifecycle.mjs`, `executeStart`) and resume
  restart (`ensureResumeStackLocked` -> `startAndWait`). It currently validates
  the record, calls `executeCompose` with `['up', '-d']`, and returns the record
  with `stackStatus: 'running'`.
- `startSandbox` failures propagate through existing lifecycle handling:
  `slice start` rolls back via `rollbackStartTransaction`; resume `startAndWait`
  persists `stackStatus: 'stopped'` and rethrows the `SliceError` unchanged.
  Existing `rollbackStartTransaction` calls `stopSandbox({ mode: 'volumes' })`
  when a non-destroyed sandbox record exists; this idempotent cleanup behavior
  stays unchanged.
- `buildComposeCommand` builds `wsl [-d <distro>] --cd <worktreePath> -- env -u
  LOOPBACK_IP COMPOSE_PROJECT_NAME=<project> SOWA_HOST_PORT_<n>=<port>...
  podman compose -p <project> -f <composeFile> <composeArgs...>`, using
  `buildManagedComposeEnv` for sorted managed environment values.
- `scripts/slice/compose.mjs` parses block-style services and currently
  captures only `container_name` and `ports`. `buildDerivedContent` replaces
  only port and container-name lines, so `image:`/`build:` lines stay verbatim
  in derived output. Existing `deriveComposePath` rejects the generated
  basename because derivation is only performed on source compose paths.
- `scripts/config.mjs` validates strict snake_case keys and returns normalized
  camelCase fields. `DEFAULT_SANDBOX` and `defaultSandbox` define exact default
  shapes asserted by tests. `configForRecord` in `scripts/slice/lifecycle.mjs`
  clones `config.worktree` and `config.sandbox` into slice records.
- Existing slice records can contain old sandbox configs without new fields;
  sandbox helpers must default missing `preStart` to `null` and missing
  `allowMutableImages` to `false`.
- CLI slice start/resume outputs are produced in `scripts/slice.mjs`
  (`writeStartOutput`, `writeSliceResult`) and currently have no warning
  rendering. Plugin slice tools format results in `index.js`
  (`formatSliceRecordResult`) and currently have no warning rendering.
- Existing lifecycle test fakes implement `probeSandboxStack`; S2 must keep
  fake sandbox runtimes from invoking real WSL and must support injecting
  warnings/hook failures in tests.
- Existing fixtures commonly use `postgres:16`; under D3 that is a warning, not
  a failure. Existing direct `startSandbox` tests do not create compose files
  on disk and must be updated to use temp worktrees with compose files because
  policy analysis reads the effective compose.
- Code comments must not cite specs, plans, docs, ADRs, or checklists. Modified
  files are UTF-8 without BOM, LF line endings, final newline.

## Approaches Considered

- **Chosen: pre-start hook in WSL plus strict effective-compose image policy
  inside `startSandbox`.** One configured `sandbox.pre_start` command runs as
  `wsl [-d <distro>] --cd <worktreePath> -- env -u LOOPBACK_IP
  COMPOSE_PROJECT_NAME=... SOWA_HOST_PORT_*=... sh -lc <command>`, matching the
  WSL/Podman runtime and managed env contract. The policy inspects the effective
  compose before hook/compose commands. On hook success, compose `down` then
  `up -d` recreates containers without relying on unverified podman-compose
  flags and preserves named volumes.
- **Rejected: host-shell hook execution.** Allows Windows-only tools but
  diverges from the WSL compose runtime, makes shell semantics
  platform-dependent, and cannot reliably use WSL Podman build tooling.
- **Rejected: `up -d --force-recreate` or `up -d --build` after hook.** Both
  rely on podman-compose 1.0.6 flags whose behavior is not live-verified in
  this environment; `down` then `up -d` uses the already-implemented and tested
  `down` command path.
- **Rejected: treating compose `build:` as a policy exemption.** SOWA does not
  pass `--build`, so `up -d` can reuse a stale same-tag image despite a build
  definition; only an executed hook, digest pin, or explicit opt-in may bypass
  the mutable-image guard.
- **Rejected: adding pre-mutation rollback state/markers.** The existing
  rollback idempotently runs `stopSandbox` cleanup and removes state; adding a
  rollback checkpoint/marker for hook/policy failures would widen scope and
  create a new recovery state machine.
- **Rejected: warning only via process stderr/console.** Less discoverable in
  plugin tool calls; structured transient warnings rendered by CLI and plugin
  tools are visible in both surfaces.
- **Rejected: persisting warnings in slice/sandbox state.** Pollutes record
  schemas and status output with ephemeral build diagnostics.

## Design

### 1. Configuration schema and record compatibility

Add two optional keys under `sandbox` in `.sowa/config.json`:

| Key | Type | Default | Validation |
| :--- | :--- | :--- | :--- |
| `pre_start` | string or null | `null` | `null`, or a string with non-empty `trim()`, no NUL, CR, LF, C0 controls, DEL, U+2028, or U+2029. Original string (including surrounding spaces) is preserved. |
| `allow_mutable_images` | boolean | `false` | Strict boolean. |

- `DEFAULT_SANDBOX`, `defaultSandbox()`, and `validateSowaConfigObject` in
  `scripts/config.mjs` include normalized fields `preStart` and
  `allowMutableImages`.
- Unknown keys remain rejected; wrong types/values throw `SowaConfigError` with
  `CONFIG_INVALID`, mapped to `SliceError` by `scripts/slice/config.mjs`.
- New records persist the fields through `configForRecord`; existing records
  without the fields are not rewritten and behave as `preStart: null`,
  `allowMutableImages: false`.
- Direct low-level calls to `startSandbox` validate these fields with the same
  rules and throw `SliceError` code `SANDBOX_INVALID_CONFIG` for invalid shapes.
- Config files without the new keys remain valid and load with defaults.

### 2. Compose service metadata and effective compose analysis

Extend the compose parser in `scripts/slice/compose.mjs` to record per-service
metadata without changing derivation output:

- `validateCompose` and `deriveCompose` results gain a `services` array in file
  order. Each entry has:
  - `name`: service name;
  - `image`: `null` when no `image:` key is present, otherwise
    `{ kind, value }`:
    - `kind: 'literal'` for a single plain/single-quoted/double-quoted scalar
      that parses and contains no `$` character (including `$$`);
      `value` is the parsed string value (quotes removed);
    - `kind: 'dynamic'` for a scalar that parses and contains `$`
      interpolation/escaping; `value` is the parsed string value without
      resolution;
    - `kind: 'unsupported'` for empty, block-scalar, flow-style, nested,
      malformed, or otherwise non-single-scalar image values; `value` is the
      trimmed inline text from the `image:` line (`''` when the value is on
      following lines or absent).
  - `hasBuild`: boolean, true when a service-level `build:` key is present
    (scalar, nested mapping, or flow mapping). Build contents are not parsed
    and `hasBuild` is informational only; policy does not treat it as a build
    step.
- Existing structural compose validation remains in force (anchors/aliases,
  `extends`/`include`, duplicate keys, indentation, unsupported syntax).
  Unsupported `image:` metadata is reported by the image policy
  (`SANDBOX_IMAGE_POLICY_VIOLATION` when not opted in), not remapped to
  `COMPOSE_UNSUPPORTED_SYNTAX`; structural parser failures still keep their
  existing `COMPOSE_*` codes.
- Add exported `analyzeComposeServices({ root, composeFile })` that reads and
  parses the same subset from a repo-relative compose path inside `root`,
  accepts both original and `.sowa-compose.generated.yml` paths (matching the
  generated basename case-insensitively on win32), and returns `{ services }`
  in file order without derivation fields. Validation matches existing
  analyzer codes: invalid root -> `COMPOSE_INVALID_ARGS`; invalid compose path
  -> `COMPOSE_PATH_INVALID`; missing/non-file -> `COMPOSE_FILE_MISSING`;
  access/read/realpath failures -> `COMPOSE_READ_FAILED`; structural failures
  keep their existing `COMPOSE_*` codes.
- Add exported pure policy evaluator
  `evaluateComposeImagePolicy({ services, hasPreStartHook, allowMutableImages })`
  returning `{ warnings, violations }`. Each entry is
  `{ service, image, kind, reason }`, where:
  - `service` is the service name;
  - `image` is the metadata `image.value`;
  - `kind` is one of `'latest'`, `'untagged'`, `'mutable-tag'`,
    `'unclassifiable'`;
  - `reason` is one of the stable strings `latest tag`,
    `untagged image (implicit latest)`, `mutable tag`,
    `unclassifiable image expression`.
- Policy classification rules:
  - when `hasPreStartHook` is true, return empty warnings and violations;
  - skip services with `image === null`;
  - for a `literal` image, trim/check validity: an empty value or value
    containing whitespace/control characters is `unclassifiable`;
  - digest pin handling is anchored and strict:
    - if the literal value contains `@`, it passes as immutable only when the
      whole value matches
      `^[^@\s]+@(?:sha256:[0-9a-fA-F]{64}|sha512:[0-9a-fA-F]{128})$`;
      a valid digest wins over any tag, including `app:latest@sha256:<valid>`;
    - any value containing `@` that does not fully match that pattern
      (invalid/truncated digest, extra suffix, etc.) is `unclassifiable`;
  - when no `@` is present, inspect the segment after the last `/`:
    - if it contains no `:`, the image is `untagged`;
    - if it contains one `:` with an empty tag or more than one `:`, the image
      is `unclassifiable`;
    - if the tag is exactly `latest`, the image is `latest`;
    - otherwise the image is `mutable-tag`;
  - `dynamic` and `unsupported` metadata are `unclassifiable`;
  - `latest`, `untagged`, and `unclassifiable` entries are violations;
    `mutable-tag` entries are warnings;
  - when `allowMutableImages` is true, violation-class entries become warnings
    and `violations` is empty;
  - entries preserve service file order and contain no environment values.
- `buildDerivedContent` remains unchanged in transformation behavior; tests
  lock that `image:` and `build:` lines (including nested build mappings) are
  preserved byte-for-byte and deterministic across repeated derivation.

### 3. Image policy errors and warnings

- `startSandbox` resolves the effective compose path using the same precedence
  and shared validation helper as `buildComposeCommand`:
  - if `sandboxRecord.derivedComposeFile !== undefined`, validate and use it;
  - else if `sandboxRecord.composeFile !== undefined`, validate and use it;
  - else use `config.sandbox.composeFile`.
  A present-but-null/invalid `derivedComposeFile`/`composeFile` throws the
  existing `SANDBOX_INVALID_RECORD`; an invalid config compose path throws
  `SANDBOX_INVALID_CONFIG`.
- Validation order in `startSandbox` preserves existing codes:
  1. non-object record -> `SANDBOX_INVALID_ARGS`;
  2. sandbox config and hook flags (`preStart`, `allowMutableImages`) ->
     `SANDBOX_INVALID_ARGS`/`SANDBOX_INVALID_CONFIG`;
  3. `normalizeDeps` -> `SANDBOX_INVALID_DEPS`;
  4. worktree path -> `SANDBOX_INVALID_ARGS`;
  5. project name and port map via `buildManagedComposeEnv` ->
     `SANDBOX_INVALID_PROJECT_NAME`/`SANDBOX_INVALID_PORT_MAP`;
  6. effective compose path resolution and validation (above).
- Analyze the effective compose under `worktreePath` before the hook or any
  compose command. Compose path/file/parse failures propagate their existing
  `COMPOSE_*` codes unchanged and perform no hook or compose spawn.
- If `violations` is non-empty, `startSandbox` throws `SliceError` with code
  `SANDBOX_IMAGE_POLICY_VIOLATION` and no hook or compose spawn. The message is
  actionable and includes the slice id, each violating service name, image
  value/expression, reason, and remediation (configure `sandbox.pre_start`,
  pin an image digest, or set `sandbox.allow_mutable_images: true`). Details
  include `sliceId`, `projectName`, `composeFile`, and a `violations` array of
  `{ service, image, kind, reason }`.
- Accepted warnings are plain strings, one per service, containing the service
  name, image value/expression, reason, and remediation. Neither messages nor
  details include host environment values, rendered `sandbox.env` values, or
  secrets; dynamic image expressions are reported as literal compose text
  without resolving them.
- Warning delivery: `startSandbox` accepts an optional `onWarning` callback in
  its argument object. If provided it must be a function; a non-function throws
  `SANDBOX_INVALID_ARGS` before policy evaluation. Exceptions thrown by a
  caller-provided callback propagate to the caller. When omitted, each warning
  is written through `console.warn` with a `Warning: ` prefix. Warnings are
  emitted after policy evaluation succeeds (including violations downgraded by
  `allowMutableImages`) and before the hook/compose commands. `startSandbox`
  still returns only the sandbox record; warnings are not attached to or
  persisted in records. If a later hook/compose step fails, already-emitted
  direct warnings remain emitted, while lifecycle discards collected warnings
  because the operation fails.

### 4. Pre-start hook and compose sequencing in `startSandbox`

- `startSandbox` reads `preStart` and `allowMutableImages` from the sandbox
  config, validates them, and builds the hook command only when `preStart` is
  non-null:
  - command `wsl`, with optional `['-d', wslDistro]`, then `['--cd',
    worktreePath, '--', 'env', '-u', 'LOOPBACK_IP', ...managedEnv,
    'sh', '-lc', preStart]`;
  - managed env comes from `buildManagedComposeEnv({ projectName:
    sandboxRecord.projectName, portMap: sandboxRecord.portMap })`, same as
    compose; project/port map/worktree path validation matches
    `buildComposeCommand`;
  - the hook command is passed as one argv element to `sh -lc`; no host shell
    interpolation, no host environment forwarding, no rendered `sandbox.env`
    injection, and no timeout (same synchronous spawn contract as compose).
- Hook execution uses `normalizeDeps(deps).spawn ?? defaultSpawn`. Non-zero
  exit, spawn throw, `result.error`, or invalid null/non-object spawn result
  throws `SliceError` code `SANDBOX_PRE_START_FAILED`. Message context is
  `Pre-start hook for slice "<sliceId>" failed...` and details include
  `sliceId`, `projectName`, `command`, `args`, and either:
  - for non-zero exit: `status` and `output`, where `output` is
    `(stderr || stdout || '').trim()` capped to the last 2000 characters,
    prefixed with `...[truncated] ` when truncated; message includes the same
    bounded output detail when non-empty;
  - for spawn throw/`result.error`/invalid result: `error` message and no
    `status`/`output`.
  Hook output is returned as produced without secret redaction; docs must state
  hooks/config must not print or contain secrets, and errors never include host
  or rendered `sandbox.env` values. Hook failure happens before any compose
  `down`/`up` spawn.
- Order inside `startSandbox`:
  1. validate record/config/hook flags/deps/paths/project/portMap as in §3;
  2. analyze effective compose and evaluate image policy (fail before any
     spawn on violations; emit warnings when accepted);
  3. if `preStart` is non-null: run hook;
  4. if `preStart` is non-null: run compose `down` through `executeCompose`
     (no `-v`, preserving named volumes) with failure code
     `SANDBOX_START_FAILED`; a `down` failure prevents `up`;
  5. run compose `up -d` through `executeCompose` with existing
     `SANDBOX_START_FAILED` behavior;
  6. return `{ ...sandboxRecord, stackStatus: 'running' }`.
- When `preStart` is null, no hook or extra `down` runs; the compose `up -d`
  argv stays exactly as before. Policy still runs and may warn/fail.

### 5. Lifecycle warning propagation and rendering

- `startSlice` and `resumeSlice` collect `onWarning` callbacks from
  `startSandbox` invocations for that operation.
- When warnings are non-empty and the operation succeeds, the returned
  lifecycle result is a shallow copy including `warnings: string[]`. Warnings
  are never written into slice or sandbox records in persisted state and are
  not attached to failed operations.
- `writeStartOutput` and `writeSliceResult` in `scripts/slice.mjs` print each
  warning to `context.writeErr` as `Warning: <text>\n`; success output on
  stdout and exit codes remain unchanged.
- `formatSliceRecordResult` in `index.js` appends each warning as a
  `Warning: <text>` line to plugin tool result content for `sowa_slice_start`
  and `sowa_slice_resume`.
- Live-stack resume does not call `startSandbox`, so it emits no policy
  warnings and runs no hook.
- Existing lifecycle failure behavior is preserved: `slice start` hook/policy
  failure triggers existing rollback (including its idempotent `stopSandbox`
  cleanup and existing rollback-incomplete error behavior); resume hook/policy
  failure preserves `stackStatus: 'stopped'` and rejects with the clear
  policy/hook error without reporting `active` or syncing portproxy.

### 6. Documentation and contract guards

- `skills/sowa-config/references/schema.md`:
  - add `pre_start` and `allow_mutable_images` rows, defaults, validation
    rules, and examples;
  - document WSL hook argv/env, execution order, non-zero fail-before-mutation,
    `down`/`up -d` recreation preserving volumes, no timeout, no secret
    output/config, and no output redaction;
  - document the image-policy matrix (bare `build:` not an executed build step,
    hook/digest exemption, latest/untagged/unclassifiable fail-closed cases,
    other mutable tag warnings, opt-in downgrade), metadata
    `literal`/`dynamic`/`unsupported` behavior, warning rendering, and that
    unsupported `image:` metadata is a policy violation rather than
    `COMPOSE_UNSUPPORTED_SYNTAX`;
  - add `SANDBOX_PRE_START_FAILED` and `SANDBOX_IMAGE_POLICY_VIOLATION` error
    mappings and clarify `config validate` still does not inspect compose image
    policy;
  - update missing-config default description and full example.
- `skills/sowa-config/SKILL.md`: clarify `config validate` scope still does not
  inspect compose image policy/hook execution, and never write secrets into
  hook commands.
- `skills/sowa-config/references/assessment.md`: inspect compose
  `image:`/`build:` metadata; fail-closed categories (`:latest`/untagged/
  unclassifiable) are repository-change gaps resolved by `pre_start` or digest
  pinning; other mutable tags are warning-level recommendations, not
  full-enablement gaps; `allow_mutable_images: true` is an explicit owner
  deviation, never the full-enablement target.
- `README.md`: document pre-start hook, mutable-image guard, warning behavior,
  effective compose evaluation, derived preservation, and new error codes.
- `scripts/check-contracts.mjs`: add required documentation/contract tokens for
  the new keys, policy semantics, and error codes in the schema/assessment
  guards so docs cannot drift.
- Update hardcoded README/skill token expectations in
  `tests/skills/contracts.test.mjs` if required by the new guards.
- Keep `AGENTS.md` unchanged; permanent checks remain `npm run check` and
  `npm test`.

### 7. Tests and fixtures

- Config tests:
  - update exact sandbox default expectations in `tests/slice/config.test.mjs`
    and `tests/compaction/config.test.mjs`;
  - cover valid/invalid `pre_start` and `allow_mutable_images` types/values
    (including single-line/control-character rules and original-string
    preservation), defaults for omitted keys, and existing slice records
    without new keys behaving as unset.
- Compose tests:
  - metadata extraction for literal/dynamic (including `$$`)/unsupported image
    values, absent image, and build scalar/mapping presence;
  - `analyzeComposeServices` supports original and generated paths (including
    win32 casing) with documented error codes;
  - derived output preserves `image:`/`build:` lines and remains deterministic;
  - policy matrix unit tests for hook exemption, anchored sha256/sha512 digest
    pins, latest, untagged, registry-port image references, other mutable tags,
    dynamic/unsupported images, malformed digest/empty tag/multiple colon
    fail-closed cases, opt-in downgrade, multiple services, and stable
    `kind`/`reason`/`image` values with no environment values.
- Sandbox tests:
  - update existing `startSandbox` tests to create temp worktree compose files;
  - policy failure/spawn ordering (zero spawn on violation), warning callback
    and `console.warn` fallback, non-function `onWarning` validation,
    actionable messages without secret env values, effective
    `derivedComposeFile` precedence, and validation-order error codes;
  - exact hook argv with/without distro, managed env, `sh -lc` argument, hook
    success -> `down` -> `up -d`, hook failure with no compose spawn and
    `SANDBOX_PRE_START_FAILED` (including bounded tail output and spawn-error
    details), down failure preventing up, no-hook existing `up -d` behavior,
    direct invalid config code `SANDBOX_INVALID_CONFIG`;
  - missing new config fields behave as `null`/`false`.
- Lifecycle tests:
  - fake sandbox runtime supports `onWarning` emission and hook/policy
    rejections; start hook/policy failure rejects with existing rollback and
    leaves no running stack, record, allocation, or portproxy rules;
  - resume dead/missing-record hook/policy failure rejects clearly, persists
    `stopped`, leaves phase unchanged, no portproxy sync; live probe does not
    call start/hook/policy;
  - warnings returned transiently on successful start/resume results when
    emitted, absent on failed results, and absent from persisted slice/sandbox
    state.
- CLI and plugin tests:
  - `slice start`/`resume` print `Warning: ...` lines to stderr while stdout
    remains unchanged; plugin tool content appends warning lines.
- Contract tests:
  - update/extend skill/documentation contract checks for the new config keys,
    policy semantics, and error codes.

## Acceptance Criteria

1. `.sowa/config.json` strictly validates `sandbox.pre_start` (string/null,
   single-line, non-empty, control-free, original string preserved) and
   `sandbox.allow_mutable_images` (boolean), defaults to `null`/`false`,
   persists through `configForRecord`, and existing records without these keys
   behave as unset.
2. Compose analyzer metadata reports per-service `image: null | { kind, value }`
   (`literal`/`dynamic`/`unsupported`) and informational `hasBuild`;
   `analyzeComposeServices` works on effective original and derived paths with
   documented error codes; derived output remains deterministic with `image:`
   and `build:` lines preserved.
3. Image policy runs inside `startSandbox` on the effective compose before any
   hook or compose spawn, after existing validation codes are preserved: hook
   or valid anchored digest pin exempts; bare `build:` does not exempt;
   `:latest`/untagged/unclassifiable (including malformed digest, empty tag,
   multiple colon, dynamic/unsupported) fail with
   `SANDBOX_IMAGE_POLICY_VIOLATION` unless `allow_mutable_images` is true;
   other mutable tags warn; `allow_mutable_images` downgrades fail-closed cases
   to warnings; policy entries use the documented
   `{ service, image, kind, reason }` shape and contain no secret env values.
4. With `pre_start`, the hook runs through WSL `sh -lc` in the slice worktree
   with managed compose env before compose mutation; non-zero/spawn failure
   throws `SANDBOX_PRE_START_FAILED` with documented bounded output details and
   no compose `down`/`up`; success runs compose `down` (no `-v`) then `up -d`.
   Without `pre_start`, only `up -d` runs with the existing argv.
5. Lifecycle start/resume hook and policy failures fail closed: start rollback
   runs the existing cleanup successfully in tests and leaves no running
   stack/records/allocation/portproxy; resume rejects clearly, persists
   `stopped`, does not sync portproxy or report `active`.
6. Accepted warnings reach CLI stderr and plugin tool content as `Warning: ...`
   lines and are returned transiently by successful lifecycle results, while
   persisted slice/sandbox records never contain warnings and failed operations
   do not return warnings.
7. Schema, assessment, SKILL/README, and contract guards document and enforce
   the new contract; all tests use mocked spawn and never spawn real WSL/Podman;
   `npm run check`, `npm test`, and `git diff --check` pass.

## Decisions Made (Architect Calls)

- Owner-approved D4: config keys `sandbox.pre_start` (string/null, default null)
  and `sandbox.allow_mutable_images` (boolean, default false).
- Owner-approved D5: hook executed in WSL with `sh -lc` in the slice worktree
  and the same managed env contract as compose; no host env or rendered
  `sandbox.env` forwarding; no timeout.
- Owner-approved D6: effective-compose image policy, transient warnings via
  lifecycle result rendered by CLI stderr and plugin content, direct
  `startSandbox` fallback to `console.warn`.
- Owner-approved D7: error codes `SANDBOX_PRE_START_FAILED` and
  `SANDBOX_IMAGE_POLICY_VIOLATION`; config errors use `CONFIG_INVALID`/direct
  `SANDBOX_INVALID_CONFIG`; compose parse errors keep existing codes.
- Owner-approved D3 tightening (framing updated): bare compose `build:` is not
  an executed build step; only pre-start hook, digest pin, or opt-in bypasses
  the mutable-image guard.
- Owner-approved D8 revision: recreate after successful hook with compose
  `down` (without `-v`) then `up -d` instead of unverified podman-compose
  `--force-recreate`.
- Owner-approved simplification: existing rollback cleanup behavior is
  preserved without pre-mutation markers/skip logic.
- Metadata shape is simplified to `{ kind, value }`; policy kind enum is
  `latest`/`untagged`/`mutable-tag`/`unclassifiable` with stable reason
  strings; `hasBuild` is informational only.
- Hook output detail is the trimmed stderr/stdout tail capped at 2000
  characters with a truncation marker and no redaction; docs warn against
  secrets in config/hook output.
- Warnings are returned only on successful lifecycle operations; failed
  operations report their thrown error.

## Expected Not Verified

- Live WSL `sh -lc` hook execution, WSL environment inheritance, and behavior
  of Windows host environment variables in WSL are not available in automated
  tests.
- Real `podman compose down`/`up -d` container recreation after a same-tag
  image rebuild, volume preservation, and podman-compose behavior on the
  configured WSL distro are not available in automated tests.
- Live image pull/run behavior for external mutable tags, live portproxy sync,
  and live OpenCode V2 host/plugin tool rendering are not available in
  automated tests and must be reported as `Not verified`, never `PASS`.
