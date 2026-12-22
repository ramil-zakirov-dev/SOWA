# Derived Compose S3 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Update consumer-facing SOWA configuration documentation and contract guards so standard compose automatic derivation, fail-closed behavior, generated-file exclusion, and the D1 `.env` policy are documented and old token-migration/reserved-key instructions cannot return.

**Architecture:** `references/schema.md` becomes the authoritative consumer contract for compose derivation and `.env` policy; `references/assessment.md` and `SKILL.md` carry the operational setup flow; `README.md` carries a concise consumer summary. `scripts/check-contracts.mjs` gains case-insensitive forbidden-phrase matching, a shared forbidden-phrase list, and new required tokens for skill/reference docs; `tests/skills/contracts.test.mjs` extends fixture coverage and guards README required/forbidden tokens.

**Tech Stack:** Node.js >=20 ESM, zero runtime dependencies, `node:test`, Markdown documentation, contract guard script.

**Spec:** `docs/superpowers/specs/2026-12-22-derived-compose-s3-design.md`
**Stage framing:** `docs/superpowers/stages/2026-12-21-derived-compose-framing.md`

## Global Constraints

- SOWA stays pure ESM JavaScript with zero runtime dependencies; Node.js `>=20`.
- Only these files may change: `skills/sowa-config/SKILL.md`, `skills/sowa-config/references/assessment.md`, `skills/sowa-config/references/schema.md`, `README.md`, `scripts/check-contracts.mjs`, `tests/skills/contracts.test.mjs`.
- Do not edit runtime JS modules, `.sowa/config.json` schema, plugin tools, `AGENTS.md`, `package.json`, `.sowa/config.json`, or runtime tests.
- Preserve every existing required token in `SKILL_REQUIRED_TOKENS`, `SKILL_REFERENCE_REQUIRED_TOKENS`, and README contract tests, and preserve existing conservative forbidden phrases.
- `sandbox.env` reserved keys `LOOPBACK_IP` and `COMPOSE_PROJECT_NAME` in `.sowa/config.json` stay documented as unchanged and distinct from compose-directory `.env`.
- Compose-directory `.env` policy is D1: always reject `SOWA_HOST_PORT_*`; reject `COMPOSE_PROJECT_NAME` only when the original compose interpolates it; always allow `LOOPBACK_IP`.
- Lifecycle derived refresh/regeneration applies only when derivation is needed (`sandboxRecord.derivedComposeFile` present or `requiresDerivation: true`); legacy tokenized compose without a sandbox derived record keeps using the original compose path and creates no derived/exclude/record state.
- Shared exclude cleanup is reference-counted: remove the managed exclude entry only when no other slice/sandbox record references the same normalized derived path.
- Forbidden-phrase matching in `check-contracts.mjs` is whitespace-normalized and case-insensitive; use contextual old-instruction phrases, not bare `token migration`, `host-port tokens`, or `compose tokens`, so negative disclaimers remain allowed.
- All modified files are UTF-8 without BOM, LF, final newline.
- Spec/plan/stage documents remain untracked under `docs/`; task commits include only files listed in each task.
- Code comments must not cite specs, plans, docs, ADRs, or checklists.
- Automated tests never invoke live WSL Podman/portproxy/session-move/host; live behavior remains expected `Not verified`.
- Never print or include `.env` values or secrets in docs, tests, or error messages.

## Review Focus

1. Forbidden-phrase guard normalization: capitalized or line-wrapped old instructions must still be rejected after whitespace normalization; covered by the case-insensitive fixture test in Task 1.
2. D1 `.env` policy vs guard wording: consumer docs must allow negative statements about manual compose rewriting and must not confuse `sandbox.env` reserved keys with compose-directory `.env`; covered by Task 2 fixture tests and required tokens in Tasks 1–3.
3. Legacy compatibility wording: documentation must not claim unconditional derived-file refresh for legacy tokenized compose without a sandbox derived record; covered by schema/README content checks and Task 1–3 acceptance steps.
4. Shared exclude cleanup and derived limits: docs must state reference-counted exclude cleanup, derived `container_name` length `<= 255`, and legacy token message constraints; covered by required tokens in Task 1 and README checks in Task 3.
5. Existing contract preservation: all prior skill/reference/README required tokens and runtime tests must stay unchanged and passing; covered by existing generic token tests and full `npm test` in every task.

## Verification Plan

- **Pipeline audit:** `skipped (unchanged since 468ecbfce4f808c9c04a677afbdd89fad12507f0)`. `AGENTS.md` `## Checks` already has Task-level and Slice-level sections; no pipeline source or permanent checks section changed since that audit-base.
- **Slice base:** `8abc8ae769611d0d4e9c6bd971becd82f1825f58` (current HEAD; parent of the Task 1 commit). Isolation is disabled (`.sowa/config.json` `worktree.enabled: false`, `sandbox.enabled: false`); work is committed directly on main by the orchestrator after each `task-verifier PASS`.
- **Task-level / Slice-level:** permanent commands from `AGENTS.md` `## Checks` — `npm run check`, `npm test`. Run both for each task and at slice verification; slice verification additionally runs `git diff --check 8abc8ae769611d0d4e9c6bd971becd82f1825f58..HEAD` and the full permanent pipeline.
- **Not applicable:** permanent opt-outs from `AGENTS.md`: install (`none — zero runtime dependencies`), single test (`none — use npm test`), lint/format (`none`), typecheck (`none`), build (`none`), integration/E2E (`none`), CI (`none`).
- **Slice exceptions:** none.
- **Expected Not verified:** live WSL Podman/portproxy/session-move behavior with derived compose, real `podman compose` parsing/startup, and live OpenCode V2 host skill/tool invocation. Automated tests mock these boundaries; report as `Not verified`, never `PASS`.

---

### Task 1: Authoritative schema contract and shared contract-guard foundation

**Files:**
- Modify: `skills/sowa-config/references/schema.md`
- Modify: `scripts/check-contracts.mjs`
- Modify: `tests/skills/contracts.test.mjs`

**Interfaces:**
- Consumes: existing `SKILL_REFERENCE_REQUIRED_TOKENS`, `SKILL_FORBIDDEN_PHRASES`, `normalizeWhitespace`, and `checkContracts` in `scripts/check-contracts.mjs`; existing fixture helpers in `tests/skills/contracts.test.mjs`.
- Produces: exported `COMPOSE_DOC_FORBIDDEN_PHRASES` string array in `scripts/check-contracts.mjs`; case-insensitive whitespace-normalized forbidden-phrase matching; extended `SKILL_REFERENCE_REQUIRED_TOKENS['references/schema.md']` and `SKILL_FORBIDDEN_PHRASES['references/schema.md']`.

- [ ] **Step 1: Add the failing case-insensitive guard test**

In `tests/skills/contracts.test.mjs`, add a test named `checkContracts matches forbidden phrases case-insensitively`. Use the existing fixture helper to append the uppercase form of an existing forbidden phrase to `skills/sowa-config/references/assessment.md`:

```js
const fixture = makeFixtureRoot(t);
fs.appendFileSync(
  path.join(fixture, 'skills', 'sowa-config', 'references', 'assessment.md'),
  '\nKEEP SANDBOX DISABLED AND EXPLAIN THE PREREQUISITES\n',
  'utf8',
);
const errors = checkContracts({ root: fixture });
assert.ok(
  errors.some(
    (error) =>
      error.includes('skills/sowa-config/references/assessment.md') &&
      error.includes('forbidden phrase'),
  ),
  JSON.stringify(errors),
);
```

- [ ] **Step 2: Run tests to verify the new test fails**

Run: `npm test`
Expected: FAIL because forbidden-phrase matching is currently case-sensitive and the uppercase phrase is not reported.

- [ ] **Step 3: Extend the contract guard with the shared compose-doc phrases and schema tokens**

In `scripts/check-contracts.mjs`:

1. Export `COMPOSE_DOC_FORBIDDEN_PHRASES` with exactly these contextual phrases:

```js
export const COMPOSE_DOC_FORBIDDEN_PHRASES = [
  'reserved .env',
  'reserved `.env`',
  'remove reserved',
  'removal of reserved',
  'host ports must be published as exact TCP tokens',
  'TCP host ports use exact',
  'UDP port lines using SOWA host-port tokens',
  'no UDP host-port tokens',
  'UDP lines with SOWA host-port tokens',
  'publishes host ports as',
  'preconditions such as tracked files, compose tokens',
  'compose port tokens',
  'compose files and tokens',
  'migrate compose tokens',
  'migrate host ports',
  'rewrite host ports as SOWA tokens',
  'rewrite host ports into SOWA tokens',
  'no reserved keys in an adjacent',
  'must not declare `LOOPBACK_IP`',
];
```

2. Add a `SKILL_FORBIDDEN_PHRASES['references/schema.md']` entry set to `[...COMPOSE_DOC_FORBIDDEN_PHRASES]` (preserve any existing schema entry phrases if present). Leave `SKILL.md` and `references/assessment.md` entries unchanged in this task.
3. Make forbidden-phrase matching case-insensitive by comparing `normalizeWhitespace(content).toLowerCase()` with `normalizeWhitespace(phrase).toLowerCase()`; keep the existing error message shape containing `forbidden phrase "<phrase>"`.
4. Append these tokens to `SKILL_REFERENCE_REQUIRED_TOKENS['references/schema.md']` while preserving every existing token: `automatic compose derivation`, `supported compose subset`, `.sowa-compose.generated.yml`, `info/exclude`, `container_name`, `original compose`, `never committed`, `SOWA_HOST_PORT_*`, `COMPOSE_PROJECT_NAME`, `LOOPBACK_IP`, `COMPOSE_PATH_INVALID`, `COMPOSE_FILE_MISSING`, `COMPOSE_READ_FAILED`, `COMPOSE_NOT_TRACKED`, `COMPOSE_UNSUPPORTED_KEY`, `COMPOSE_LOOPBACK_IP`, `COMPOSE_UNSUPPORTED_SYNTAX`, `COMPOSE_UNSUPPORTED_PORT`, `COMPOSE_UDP_UNSUPPORTED`, `COMPOSE_INVALID_TOKEN`, `COMPOSE_PORT_RANGE`, `COMPOSE_INVALID_CONTAINER_NAME`, `COMPOSE_DOTENV_MANAGED_KEY`, `COMPOSE_DOTENV_READ_FAILED`, `COMPOSE_PORTS_MISMATCH`, `COMPOSE_DERIVED_PATH_CONFLICT`, `COMPOSE_DERIVED_REGENERATION_FAILED`, `COMPOSE_DERIVED_WRITE_FAILED`, `COMPOSE_DERIVED_NOT_IGNORED`, `GIT_LOCAL_EXCLUDE_FAILED`.

- [ ] **Step 4: Run the contract check to capture the red documentation state**

Run: `npm run check`
Expected: FAIL with missing schema required tokens and forbidden phrases from the current `references/schema.md`.

- [ ] **Step 5: Rewrite `skills/sowa-config/references/schema.md` compose contract**

Update `references/schema.md` per the S3 spec:

- Keep `.sowa/config.json` schema, `sandbox.env` rules, compaction, execution, shell-timeout, and examples unchanged. Add a note near `sandbox.env` rules that `LOOPBACK_IP`/`COMPOSE_PROJECT_NAME` reserved keys there belong to `.sowa/config.json` and are distinct from the compose-directory `.env` policy.
- Update Validation Scope to say `config validate` does not check git tracking, `.gitignore`, clean tree, compose file existence/supported subset, derived-path conflicts, compose-directory `.env` policy, or portproxy helper status.
- Rewrite `### Sandbox and Compose File` to include all of the following, using the exact required tokens listed in Step 3:
  - `sandbox.compose_file` resolves inside the repository root to an existing regular file and must be tracked at HEAD before slice start (`COMPOSE_NOT_TRACKED`).
  - Standard compose remains standard; SOWA automatic compose derivation writes deterministic sibling `.sowa-compose.generated.yml` in the slice worktree; original compose is never modified and remains usable with plain `docker compose up`.
  - Derived output details: published TCP host ports become exact `${SOWA_HOST_PORT_<logicalPort>:?<message>}` tokens; standard ports use `SOWA host port <logicalPort>` as message; legacy tokens preserve their message; literal `container_name` becomes `<projectName>-<value>`; deterministic LF output with `# Generated by SOWA; do not edit.` header; port reallocation changes managed env values only.
  - Local exclusion and lifecycle: managed local exclude entry in shared `<git-common-dir>/info/exclude` under repo-local lock; derived file and exclude machinery are never committed; preserved while worktree exists; on worktree removal (rollback, close volumes, discard, closed-pending teardown volumes), derived file is removed and exclude entry is removed only when no other slice/sandbox record references the same normalized derived path; when derivation is needed (`sandboxRecord.derivedComposeFile` present or `requiresDerivation: true`), resume/lifecycle refresh/regenerate missing or stale derived and repair lost exclude; `COMPOSE_PORTS_MISMATCH` on logical-port drift; invalid/missing original compose fails closed instead of using stale derived; legacy tokenized compose without a sandbox derived record (including literal `container_name`) keeps using original compose path and creates no derived/exclude/record state.
  - Supported compose subset: block-style compose with top-level `services:` mapping; short and long TCP port syntax; numeric host/container ports `1..65535`; optional `127.0.0.1`/`0.0.0.0` host IP normalized to `127.0.0.1`; optional `/tcp`; literal unique `container_name` matching `^[A-Za-z0-9][A-Za-z0-9_.-]*$` without interpolation; derived `<projectName>-<value>` `<= 255` characters. Rejected constructs: anchors/aliases/merge keys, flow-style for services/ports/container_name, tab indentation in structural lines (tabs inside block-scalar bodies are scalar content), multi-document markers, `extends:`/`include:`, `LOOPBACK_IP` outside comments (including block-scalar content), UDP/SCTP/non-TCP protocols, port ranges, ephemeral/container-only ports, dynamic port interpolation, unsupported host IPs/IPv6, malformed/out-of-position `SOWA_HOST_PORT` references, invalid/duplicate/too-long `container_name`.
  - Legacy exact `${SOWA_HOST_PORT_<port>:?<message>}` tokens accepted only in published host-port position and normalized; messages cannot contain quotes, backslashes, braces, dollar signs, or control characters; malformed/out-of-position forms fail closed.
  - Consumer-visible fail-closed error table/list with accurate mapping: file/path (`COMPOSE_PATH_INVALID`, `COMPOSE_FILE_MISSING`, `COMPOSE_READ_FAILED`, `COMPOSE_NOT_TRACKED`); unsupported compose (`COMPOSE_UNSUPPORTED_KEY`, `COMPOSE_LOOPBACK_IP`, `COMPOSE_UNSUPPORTED_SYNTAX`, `COMPOSE_UNSUPPORTED_PORT`, `COMPOSE_UDP_UNSUPPORTED`, `COMPOSE_INVALID_CONTAINER_NAME`); legacy tokens (`COMPOSE_INVALID_TOKEN` for malformed/non-exact/out-of-position forms including legacy port `0`, leading zeros, or more than five digits; `COMPOSE_PORT_RANGE` only for an exact legacy token numeric value outside `1..65535`; standard numeric ports outside `1..65535` report `COMPOSE_UNSUPPORTED_PORT`); compose-directory `.env` (`COMPOSE_DOTENV_MANAGED_KEY`, `COMPOSE_DOTENV_READ_FAILED`); derived lifecycle (`COMPOSE_PORTS_MISMATCH`, `COMPOSE_DERIVED_PATH_CONFLICT`, `COMPOSE_DERIVED_REGENERATION_FAILED`, `COMPOSE_DERIVED_WRITE_FAILED`, `COMPOSE_DERIVED_NOT_IGNORED`, `GIT_LOCAL_EXCLUDE_FAILED`).
  - Compose-directory `.env` policy (D1): always reject `SOWA_HOST_PORT_*` (`COMPOSE_DOTENV_MANAGED_KEY`); reject `COMPOSE_PROJECT_NAME` only when the original compose interpolates it outside comments (including block-scalar content; `$$` escaping does not count); allow `LOOPBACK_IP` always while the original compose still cannot reference it outside comments (`COMPOSE_LOOPBACK_IP`).
  - Keep `${VAR}` environment availability (`CONFIG_MISSING_ENV`) and portproxy helper prerequisites unchanged.
- Do not include any phrase from `COMPOSE_DOC_FORBIDDEN_PHRASES` in the new schema text; use wording such as "compose-directory `.env` policy" and "`sandbox.env` reserved keys" instead.

- [ ] **Step 6: Run checks and commit**

Run:
```bash
npm run check
npm test
git diff --check
```
Expected: `npm run check` prints `sowa check-contracts: ok (6 agents, 1 skill, workflow.md)`; `npm test` passes all tests including the new case-insensitive guard test; `git diff --check` is clean.

Commit:
```bash
git add -- skills/sowa-config/references/schema.md scripts/check-contracts.mjs tests/skills/contracts.test.mjs
git commit -m "docs(skills): document derived compose contract in schema reference"
```

---

### Task 2: Update skill rules and assessment setup flow

**Files:**
- Modify: `skills/sowa-config/SKILL.md`
- Modify: `skills/sowa-config/references/assessment.md`
- Modify: `scripts/check-contracts.mjs`
- Modify: `tests/skills/contracts.test.mjs`

**Interfaces:**
- Consumes: exported `COMPOSE_DOC_FORBIDDEN_PHRASES` and case-insensitive matching from Task 1.
- Produces: extended `SKILL_REQUIRED_TOKENS`; extended `SKILL_REFERENCE_REQUIRED_TOKENS['references/assessment.md']`; `COMPOSE_DOC_FORBIDDEN_PHRASES` appended to `SKILL_FORBIDDEN_PHRASES['SKILL.md']` and `SKILL_FORBIDDEN_PHRASES['references/assessment.md']`.

- [ ] **Step 1: Add failing legacy-instruction guard test**

In `tests/skills/contracts.test.mjs`, add a test named `checkContracts rejects legacy reserved-env cleanup instructions in skill docs`. For each of these fixtures, append the legacy phrase, call `checkContracts`, and assert an error contains the file path and `forbidden phrase`:

```js
[
  ['skills/sowa-config/SKILL.md', 'edits to remove reserved `.env` keys remain uncommitted follow-ups'],
  [
    'skills/sowa-config/references/assessment.md',
    'a compliant compose file, reserved `.env` key removal, or a non-git baseline initial commit',
  ],
]
```

- [ ] **Step 2: Run tests to verify the new test fails**

Run: `npm test`
Expected: FAIL because those forbidden phrases are not yet registered for `SKILL.md` and `references/assessment.md` (or are not matched).

- [ ] **Step 3: Extend contract guard tokens and forbidden phrases**

In `scripts/check-contracts.mjs`:

1. Append to `SKILL_REQUIRED_TOKENS` while preserving every existing token: `automatic compose derivation`, `supported compose subset`, `.sowa-compose.generated.yml`, `fail closed`, `original compose`, `never committed`, `SOWA_HOST_PORT_*`, `COMPOSE_PROJECT_NAME`, `LOOPBACK_IP`.
2. Append `COMPOSE_DOC_FORBIDDEN_PHRASES` to `SKILL_FORBIDDEN_PHRASES['SKILL.md']` and `SKILL_FORBIDDEN_PHRASES['references/assessment.md']` after their existing phrases; preserve all existing phrases.
3. Append to `SKILL_REFERENCE_REQUIRED_TOKENS['references/assessment.md']` while preserving every existing token: `automatic compose derivation`, `supported compose subset`, `.sowa-compose.generated.yml`, `info/exclude`, `original compose`, `never committed`, `SOWA_HOST_PORT_*`, `COMPOSE_PROJECT_NAME`, `LOOPBACK_IP`, `COMPOSE_DOTENV_MANAGED_KEY`, `COMPOSE_DERIVED_PATH_CONFLICT`.

- [ ] **Step 4: Run the contract check to capture the red documentation state**

Run: `npm run check`
Expected: FAIL on current `SKILL.md` and `references/assessment.md` with missing new required tokens and forbidden legacy phrases.

- [ ] **Step 5: Rewrite `skills/sowa-config/SKILL.md`**

Update `SKILL.md` per the S3 spec:

- State that compose files remain standard and SOWA performs automatic compose derivation: deterministic sibling `.sowa-compose.generated.yml` in the slice worktree, locally git-excluded, used for slice lifecycle; original compose is not modified; derived file and exclude machinery are never committed.
- State that the skill must not rewrite standard compose host ports into SOWA tokens; assess compose files against the supported compose subset and legacy token acceptance in `references/schema.md`; unsupported constructs, derived-path conflicts, port drift, and derivation failures fail closed with actionable errors.
- Replace blanket reserved-`.env` cleanup rules with D1: never stage/commit `.env` or secret-bearing files; edits to compose-directory `.env` remain uncommitted follow-ups; edit compose-directory `.env` only to remove `SOWA_HOST_PORT_*` always or `COMPOSE_PROJECT_NAME` only when the original compose interpolates it; never require removing `LOOPBACK_IP` or unused `COMPOSE_PROJECT_NAME`; never print secret values.
- Update workflow assessment to inspect compose candidates for supported compose subset, legacy token acceptance, derived-path conflicts, and compose-directory `.env` policy instead of token shape and blanket reserved keys.
- Update the `config validate` caveat to list tracked files, supported compose subset, derived-path conflicts, `.env` policy, `.gitignore`, clean tree, and portproxy helper.
- Preserve all existing full-enablement, enablement-spec, confirmation, validation, `CONFIG_MISSING_ENV`, shell-timeout, reference, and follow-up sections and tokens.
- Do not include any phrase from `COMPOSE_DOC_FORBIDDEN_PHRASES`; use wording such as "compose-directory `.env` policy", "rejected compose-directory `.env` keys", and "`sandbox.env` reserved keys".

- [ ] **Step 6: Rewrite `skills/sowa-config/references/assessment.md`**

Update `assessment.md` per the S3 spec:

- Compose files checklist: verify configured/candidate compose path resolves inside repository root to existing regular file and is tracked at HEAD before slice start (`COMPOSE_NOT_TRACKED`); assess supported compose subset; verify deterministic sibling `.sowa-compose.generated.yml` is not compose file, not in `worktree.copy`, not tracked, not pre-existing user file (`COMPOSE_DERIVED_PATH_CONFLICT`); no manual `.gitignore` entry needed because SOWA manages shared `<git-common-dir>/info/exclude`; exact legacy `${SOWA_HOST_PORT_<port>:?<message>}` tokens accepted only in published host-port position and normalized so existing tokenized projects do not need rewriting; inspect compose-directory `.env` for D1 only (`SOWA_HOST_PORT_*` always rejected with `COMPOSE_DOTENV_MANAGED_KEY`, `COMPOSE_PROJECT_NAME` rejected only when original compose interpolates it, `LOOPBACK_IP` allowed always).
- Compose seeds section remains unchanged in intent.
- Full-enablement target sandbox paragraph: keep sandbox enabled on Windows despite missing prerequisites; replace tokenized-compose compliance with supported standard compose subset and automatic compose derivation; non-compliant compose is repository-change gap with concrete remediation from project facts; state no manual compose rewriting is required, derived file generated automatically and never committed, compose-directory `.env` remediation follows D1; keep no-compose/no-seed owner question and non-Windows limitation rules.
- Gap classification, proposal format, validation handling, and write protocol: replace compliant-compose/reserved-`.env` wording with supported compose file and rejected compose-directory `.env` keys; validation preconditions list tracked status, `.gitignore`, clean tree, compose supported subset, derived-path conflicts, compose-directory `.env` policy, portproxy helper; apply changes may create/update supported standard compose, remove only rejected compose-directory `.env` keys under D1, write enablement spec; never add `.sowa-compose.generated.yml` or local exclude machinery to commit plan; `.env` edits limited to `SOWA_HOST_PORT_*` always and `COMPOSE_PROJECT_NAME` only when original compose interpolates it, never remove `LOOPBACK_IP` or unused `COMPOSE_PROJECT_NAME`, never print secret values, never stage/commit `.env`; non-git baseline commit list remains config, compose, `.gitignore`, enablement spec; generated derived file/local exclude not committed.
- Preserve all existing required tokens and unrelated sections; do not include any phrase from `COMPOSE_DOC_FORBIDDEN_PHRASES`.

- [ ] **Step 7: Run checks and commit**

Run:
```bash
npm run check
npm test
git diff --check
```
Expected: `npm run check` prints `sowa check-contracts: ok (6 agents, 1 skill, workflow.md)`; `npm test` passes; `git diff --check` is clean.

Commit:
```bash
git add -- skills/sowa-config/SKILL.md skills/sowa-config/references/assessment.md scripts/check-contracts.mjs tests/skills/contracts.test.mjs
git commit -m "docs(skills): update sowa-config setup flow for automatic compose derivation"
```

---

### Task 3: Update README consumer summary and README contract guards

**Files:**
- Modify: `README.md`
- Modify: `tests/skills/contracts.test.mjs`

**Interfaces:**
- Consumes: exported `COMPOSE_DOC_FORBIDDEN_PHRASES` from `scripts/check-contracts.mjs`.
- Produces: extended README contract required-token test; README forbidden-phrase test using case-insensitive whitespace normalization.

- [ ] **Step 1: Write failing README guard tests**

In `tests/skills/contracts.test.mjs`:

1. Import `COMPOSE_DOC_FORBIDDEN_PHRASES` from `../../scripts/check-contracts.mjs`.
2. Extend the existing `README documents the sowa-config skill and validation command` required token list with: `automatic compose derivation`, `supported compose subset`, `.sowa-compose.generated.yml`, `info/exclude`, `original compose`, `never committed`, `container_name`, `SOWA_HOST_PORT_*`, `COMPOSE_PROJECT_NAME`, `LOOPBACK_IP`, `fail closed`, `COMPOSE_UNSUPPORTED_SYNTAX`, `COMPOSE_UNSUPPORTED_PORT`, `COMPOSE_DOTENV_MANAGED_KEY`, `COMPOSE_PORTS_MISMATCH`, `COMPOSE_DERIVED_PATH_CONFLICT`, `COMPOSE_DERIVED_REGENERATION_FAILED`, `COMPOSE_DERIVED_WRITE_FAILED`, `COMPOSE_DERIVED_NOT_IGNORED`, `GIT_LOCAL_EXCLUDE_FAILED`.
3. Add a test named `README avoids old compose token-migration and reserved-env instructions`:

```js
const readme = readRepoFile('README.md');
const normalized = readme.replace(/\s+/g, ' ').toLowerCase();
for (const phrase of COMPOSE_DOC_FORBIDDEN_PHRASES) {
  assert.equal(
    normalized.includes(phrase.replace(/\s+/g, ' ').toLowerCase()),
    false,
    `README.md contains forbidden phrase: ${phrase}`,
  );
}
```

- [ ] **Step 2: Run tests to verify README tests fail**

Run: `npm test`
Expected: FAIL because `README.md` is missing the new required tokens and contains old token-migration/reserved-key phrases.

- [ ] **Step 3: Rewrite the relevant `README.md` sections**

Update `README.md` per the S3 spec:

- In the `sowa-config` section enablement-path example, replace compliant compose/reserved-`.env` removal examples with a supported standard compose file and remediation of rejected compose-directory `.env` keys; state SOWA derives compose automatically and no manual compose rewriting or removal of allowed `.env` keys is required.
- In Slice Isolation, rewrite the WSL Podman sandbox bullet: automatic compose derivation, deterministic sibling `.sowa-compose.generated.yml`, local shared `info/exclude`, original compose untouched, port allocation/project scoping, lifecycle preserve/remove behavior, reference-counted shared exclude cleanup.
- Add a concise `Compose Derivation and .env Policy` subsection covering:
  - supported compose subset and rejected constructs, including derived `container_name` length `<= 255` and legacy token message constraints;
  - exact legacy `${SOWA_HOST_PORT_<port>:?<message>}` token acceptance in published host-port position and normalization, plus legacy tokenized compose without a sandbox derived record continuing on the original compose path;
  - fail closed with error examples: `COMPOSE_UNSUPPORTED_SYNTAX`, `COMPOSE_UNSUPPORTED_PORT`, `COMPOSE_DOTENV_MANAGED_KEY`, `COMPOSE_PORTS_MISMATCH`, `COMPOSE_DERIVED_PATH_CONFLICT`, `COMPOSE_DERIVED_REGENERATION_FAILED`, `COMPOSE_DERIVED_WRITE_FAILED`, `COMPOSE_DERIVED_NOT_IGNORED`, `GIT_LOCAL_EXCLUDE_FAILED`; pointer to `skills/sowa-config/references/schema.md` for complete contract;
  - generated-file exclusion (`info/exclude`, never committed, no manual `.gitignore` entry required), reference-counted shared exclude cleanup, and preserve/remove lifecycle;
  - D1 `.env` policy with `SOWA_HOST_PORT_*`, `COMPOSE_PROJECT_NAME`, `LOOPBACK_IP`, noting `sandbox.env` reserved keys unchanged.
- Update the `config validate` caveat from compose port tokens to compose supported subset, derived-path conflicts, and compose-directory `.env` policy.
- Preserve all existing README contract tokens, live-host caveats, and unrelated sections; do not include any phrase from `COMPOSE_DOC_FORBIDDEN_PHRASES`.

- [ ] **Step 4: Run checks and commit**

Run:
```bash
npm run check
npm test
git diff --check
```
Expected: `npm run check` prints `sowa check-contracts: ok (6 agents, 1 skill, workflow.md)`; `npm test` passes all tests; `git diff --check` is clean.

Commit:
```bash
git add -- README.md tests/skills/contracts.test.mjs
git commit -m "docs: document automatic compose derivation in README"
```
