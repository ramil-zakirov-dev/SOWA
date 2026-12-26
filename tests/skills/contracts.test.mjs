import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  AGENT_SPEC_REVIEW_TOKENS,
  COMPOSE_DOC_FORBIDDEN_PHRASES,
  SKILL_FORBIDDEN_PHRASES,
  SKILL_REFERENCE_REQUIRED_TOKENS,
  SKILL_REQUIRED_TOKENS,
  SPEC_REVIEW_TRIAGE_REQUIRED_TOKENS,
  STAGE_FRAMING_CAPTURE_REQUIRED_TOKENS,
  WORKFLOW_SPEC_REVIEW_TOKENS,
  checkContracts,
} from '../../scripts/check-contracts.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CHECK_SCRIPT = path.join(REPO_ROOT, 'scripts', 'check-contracts.mjs');
const readRepoFile = (relPath) =>
  fs.readFileSync(path.join(REPO_ROOT, ...relPath.split('/')), 'utf8');

const makeFixtureRoot = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sowa-skill-contracts-'));
  t.after(() =>
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  );
  for (const name of ['agents', 'rules', 'skills']) {
    fs.cpSync(path.join(REPO_ROOT, name), path.join(dir, name), { recursive: true });
  }
  return dir;
};

const writeSkillFile = (fixture, relPath, content = '') => {
  const target = path.join(fixture, ...relPath.split('/'));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
  return target;
};

const replaceSkillToken = (fixture, relPath, token) => {
  const target = path.join(fixture, ...relPath.split('/'));
  const raw = fs.readFileSync(target, 'utf8');
  assert.ok(raw.includes(token), `fixture ${relPath} should contain ${token}`);
  fs.writeFileSync(target, raw.split(token).join(''), 'utf8');
};

test('checkContracts passes on the repository and CLI reports three skills', () => {
  assert.deepEqual(checkContracts(), []);
  assert.deepEqual(checkContracts({ root: REPO_ROOT }), []);

  const result = spawnSync(process.execPath, [CHECK_SCRIPT], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /sowa check-contracts: ok/);
  assert.equal(
    result.stdout.trim(),
    'sowa check-contracts: ok (7 agents, 3 skills, workflow.md)',
  );
});

test('checkContracts reports a missing spec-review-triage skill file', (t) => {
  const fixture = makeFixtureRoot(t);
  fs.rmSync(path.join(fixture, 'skills', 'spec-review-triage', 'SKILL.md'));

  const errors = checkContracts({ root: fixture });
  assert.ok(
    errors.some(
      (error) => error.includes('skills/spec-review-triage/SKILL.md: missing'),
    ),
    JSON.stringify(errors),
  );
});

test('checkContracts reports missing spec-review-triage required tokens', (t) => {
  for (const token of SPEC_REVIEW_TRIAGE_REQUIRED_TOKENS) {
    const fixture = makeFixtureRoot(t);
    replaceSkillToken(
      fixture,
      'skills/spec-review-triage/SKILL.md',
      token,
    );

    const errors = checkContracts({ root: fixture });
    assert.ok(
      errors.some(
        (error) =>
          error.includes('skills/spec-review-triage/SKILL.md') &&
          error.includes('missing required token') &&
          error.includes(token),
      ),
      `expected missing token error for ${token}, got: ${JSON.stringify(errors)}`,
    );
  }
});

test('checkContracts reports missing workflow spec-review tokens', (t) => {
  for (const token of WORKFLOW_SPEC_REVIEW_TOKENS) {
    const fixture = makeFixtureRoot(t);
    replaceSkillToken(fixture, 'rules/workflow.md', token);

    const errors = checkContracts({ root: fixture });
    assert.ok(
      errors.some(
        (error) =>
          error.includes('rules/workflow.md') &&
          error.includes('missing required spec-review token') &&
          error.includes(token),
      ),
      `expected missing workflow spec-review token error for ${token}, got: ${JSON.stringify(errors)}`,
    );
  }
});

test('checkContracts reports missing spec-reviewer delta tokens', (t) => {
  for (const token of AGENT_SPEC_REVIEW_TOKENS) {
    const fixture = makeFixtureRoot(t);
    replaceSkillToken(fixture, 'agents/spec-reviewer.md', token);

    const errors = checkContracts({ root: fixture });
    assert.ok(
      errors.some(
        (error) =>
          error.includes('agents/spec-reviewer.md') &&
          error.includes('missing required spec-review token') &&
          error.includes(token),
      ),
      `expected missing spec-reviewer token error for ${token}, got: ${JSON.stringify(errors)}`,
    );
  }
});

test('checkContracts reports a missing stage-framing-capture skill file', (t) => {
  const fixture = makeFixtureRoot(t);
  fs.rmSync(path.join(fixture, 'skills', 'stage-framing-capture', 'SKILL.md'));

  const errors = checkContracts({ root: fixture });
  assert.ok(
    errors.some(
      (error) => error.includes('skills/stage-framing-capture/SKILL.md: missing'),
    ),
    JSON.stringify(errors),
  );
});

test('checkContracts reports missing stage-framing-capture required tokens', (t) => {
  for (const token of STAGE_FRAMING_CAPTURE_REQUIRED_TOKENS) {
    const fixture = makeFixtureRoot(t);
    replaceSkillToken(
      fixture,
      'skills/stage-framing-capture/SKILL.md',
      token,
    );

    const errors = checkContracts({ root: fixture });
    assert.ok(
      errors.some(
        (error) =>
          error.includes('skills/stage-framing-capture/SKILL.md') &&
          error.includes('missing required token') &&
          error.includes(token),
      ),
      `expected missing token error for ${token}, got: ${JSON.stringify(errors)}`,
    );
  }
});

test('checkContracts reports a missing skills directory', (t) => {
  const fixture = makeFixtureRoot(t);
  fs.rmSync(path.join(fixture, 'skills'), { recursive: true, force: true });

  const errors = checkContracts({ root: fixture });
  assert.ok(
    errors.some(
      (error) => error.includes('skills/') && error.includes('directory missing'),
    ),
    JSON.stringify(errors),
  );
});

test('checkContracts reports a missing expected skill file', (t) => {
  const fixture = makeFixtureRoot(t);
  fs.rmSync(path.join(fixture, 'skills', 'sowa-config', 'SKILL.md'));

  const errors = checkContracts({ root: fixture });
  assert.ok(
    errors.some((error) => error.includes('skills/sowa-config/SKILL.md: missing')),
    JSON.stringify(errors),
  );
});

test('checkContracts reports an unexpected skill directory', (t) => {
  const fixture = makeFixtureRoot(t);
  writeSkillFile(
    fixture,
    'skills/extra/SKILL.md',
    ['---', 'name: Extra', 'description: Extra skill', '---', '', 'Body.'].join('\n'),
  );

  const errors = checkContracts({ root: fixture });
  assert.ok(
    errors.some(
      (error) =>
        error.includes('skills/extra/SKILL.md') && error.includes('unexpected'),
    ),
    JSON.stringify(errors),
  );
});

test('checkContracts reports skill frontmatter parse errors', (t) => {
  const fixture = makeFixtureRoot(t);
  const skillPath = path.join(fixture, 'skills', 'sowa-config', 'SKILL.md');
  const raw = fs.readFileSync(skillPath, 'utf8');
  const withoutDescription = raw.replace(/^description:.*$/m, '');
  assert.notEqual(withoutDescription, raw);
  fs.writeFileSync(skillPath, withoutDescription, 'utf8');

  const errors = checkContracts({ root: fixture });
  assert.ok(
    errors.some(
      (error) =>
        error.includes('skills/sowa-config/SKILL.md') &&
        error.includes('Skill "sowa-config"') &&
        error.includes('description'),
    ),
    JSON.stringify(errors),
  );
});

test('checkContracts reports an empty skill body', (t) => {
  const fixture = makeFixtureRoot(t);
  const skillPath = path.join(fixture, 'skills', 'sowa-config', 'SKILL.md');
  const raw = fs.readFileSync(skillPath, 'utf8');
  const match = raw.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n/);
  assert.ok(match);
  fs.writeFileSync(skillPath, `${match[0]}\n`, 'utf8');

  const errors = checkContracts({ root: fixture });
  assert.ok(
    errors.some(
      (error) =>
        error.includes('skills/sowa-config/SKILL.md') && error.includes('empty skill body'),
    ),
    JSON.stringify(errors),
  );
});

test('checkContracts reports missing required skill tokens', (t) => {
  for (const token of SKILL_REQUIRED_TOKENS) {
    const fixture = makeFixtureRoot(t);
    replaceSkillToken(fixture, 'skills/sowa-config/SKILL.md', token);

    const errors = checkContracts({ root: fixture });
    assert.ok(
      errors.some(
        (error) =>
          error.includes('skills/sowa-config/SKILL.md') &&
          error.includes('missing required token') &&
          error.includes(token),
      ),
      `expected missing token error for ${token}, got: ${JSON.stringify(errors)}`,
    );
  }
});

test('checkContracts reports missing skill reference files', (t) => {
  for (const ref of ['references/schema.md', 'references/assessment.md']) {
    const fixture = makeFixtureRoot(t);
    fs.rmSync(path.join(fixture, 'skills', 'sowa-config', ...ref.split('/')));

    const errors = checkContracts({ root: fixture });
    assert.ok(
      errors.some((error) => error.includes(`skills/sowa-config/${ref}: missing`)),
      `expected missing reference error for ${ref}, got: ${JSON.stringify(errors)}`,
    );
  }
});

test('checkContracts reports missing required skill reference tokens', (t) => {
  for (const [ref, tokens] of Object.entries(SKILL_REFERENCE_REQUIRED_TOKENS)) {
    for (const token of tokens) {
      const fixture = makeFixtureRoot(t);
      replaceSkillToken(fixture, `skills/sowa-config/${ref}`, token);

      const errors = checkContracts({ root: fixture });
      assert.ok(
        errors.some(
          (error) =>
            error.includes(`skills/sowa-config/${ref}`) &&
            error.includes('missing required token') &&
            error.includes(token),
        ),
        `expected missing reference token error for ${ref}: ${token}, got: ${JSON.stringify(errors)}`,
      );
    }
  }
});

test('checkContracts reports forbidden patterns in skill markdown', (t) => {
  for (const [relPath, injection] of [
    ['skills/sowa-config/SKILL.md', 'Contact C:\\Users\\demo for details.'],
    ['skills/sowa-config/references/assessment.md', 'Use opencode-go/model for this agent.'],
    ['skills/stage-framing-capture/SKILL.md', 'Contact C:\\Users\\demo for details.'],
    ['skills/spec-review-triage/SKILL.md', 'Contact C:\\Users\\demo for details.'],
  ]) {
    const fixture = makeFixtureRoot(t);
    const target = path.join(fixture, ...relPath.split('/'));
    fs.appendFileSync(target, `\n${injection}\n`, 'utf8');

    const errors = checkContracts({ root: fixture });
    assert.ok(
      errors.some((error) => error.includes(relPath) && error.includes('forbidden')),
      `expected forbidden pattern error in ${relPath}, got: ${JSON.stringify(errors)}`,
    );
  }
});

test('checkContracts reports forbidden conservative phrases in skill markdown', (t) => {
  for (const [relFile, phrases] of Object.entries(SKILL_FORBIDDEN_PHRASES)) {
    for (const phrase of phrases) {
      const fixture = makeFixtureRoot(t);
      const relPath = `skills/sowa-config/${relFile}`;
      const target = path.join(fixture, ...relPath.split('/'));
      fs.appendFileSync(target, `\n${phrase}\n`, 'utf8');

      const errors = checkContracts({ root: fixture });
      assert.ok(
        errors.some(
          (error) =>
            error.includes(relPath) &&
            error.includes('forbidden phrase') &&
            error.includes(phrase),
        ),
        `expected forbidden phrase error for ${phrase} in ${relPath}, got: ${JSON.stringify(errors)}`,
      );
    }
  }
});

test('checkContracts normalizes whitespace when matching forbidden phrases', (t) => {
  for (const [relFile, wrappedPhrase] of [
    ['references/assessment.md', 'keep sandbox\n  disabled and explain the prerequisites'],
    ['SKILL.md', 'whether to enable worktree\n  isolation and sandbox'],
  ]) {
    const fixture = makeFixtureRoot(t);
    const relPath = `skills/sowa-config/${relFile}`;
    const target = path.join(fixture, ...relPath.split('/'));
    fs.appendFileSync(target, `\n${wrappedPhrase}\n`, 'utf8');

    const errors = checkContracts({ root: fixture });
    assert.ok(
      errors.some(
        (error) => error.includes(relPath) && error.includes('forbidden phrase'),
      ),
      `expected whitespace-normalized forbidden phrase error in ${relPath}, got: ${JSON.stringify(errors)}`,
    );
  }
});

test('checkContracts matches forbidden phrases case-insensitively', (t) => {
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
});

test('checkContracts rejects legacy reserved-env cleanup instructions in skill docs', (t) => {
  for (const [relPath, legacyPhrase] of [
    [
      'skills/sowa-config/SKILL.md',
      'edits to remove reserved `.env` keys remain uncommitted follow-ups',
    ],
    [
      'skills/sowa-config/references/assessment.md',
      'a compliant compose file, reserved `.env` key removal, or a non-git baseline initial commit',
    ],
  ]) {
    const fixture = makeFixtureRoot(t);
    const target = path.join(fixture, ...relPath.split('/'));
    fs.appendFileSync(target, `\n${legacyPhrase}\n`, 'utf8');

    const errors = checkContracts({ root: fixture });
    assert.ok(
      errors.some(
        (error) => error.includes(relPath) && error.includes('forbidden phrase'),
      ),
      `expected legacy forbidden phrase error in ${relPath}, got: ${JSON.stringify(errors)}`,
    );
  }
});

test('checkContracts rejects the CLI placeholder in skill references', (t) => {
  const fixture = makeFixtureRoot(t);
  const target = path.join(fixture, 'skills', 'sowa-config', 'references', 'schema.md');
  fs.appendFileSync(target, '\n{{SOWA_CLI}}\n', 'utf8');

  const errors = checkContracts({ root: fixture });
  assert.ok(
    errors.some(
      (error) =>
        error.includes('skills/sowa-config/references/schema.md') &&
        error.includes('forbidden {{SOWA_CLI}} placeholder in references'),
    ),
    JSON.stringify(errors),
  );
});

test('README documents the sowa-config skill and validation command', () => {
  const readme = readRepoFile('README.md');
  for (const token of [
    'sowa-config',
    'spec-review-triage',
    'stage-framing-capture',
    'already_answered',
    'self_resolvable',
    'owner_blocker',
    'Auto-Resolved / Architect Calls',
    'independent of brainstorming history',
    'R<round>/<id>',
    'User Review Gate',
    'execution.auto_start: false',
    'execution.auto_start: true',
    'fresh-context',
    'Revision Log',
    'owner-delegated',
    'config validate',
    'ctx.skill.transform',
    'subagents.shell_timeout',
    'max_timeout_ms',
    'default_timeout_ms',
    '3600000',
    'background: true',
    'Code Mode',
    'first matching rule',
    'full-enablement target',
    'enablement spec',
    'automatic compose derivation',
    'supported compose subset',
    '.sowa-compose.generated.yml',
    'info/exclude',
    'original compose',
    'never committed',
    'container_name',
    'SOWA_HOST_PORT_*',
    'COMPOSE_PROJECT_NAME',
    'LOOPBACK_IP',
    'fail closed',
    'COMPOSE_UNSUPPORTED_SYNTAX',
    'COMPOSE_UNSUPPORTED_PORT',
    'COMPOSE_DOTENV_MANAGED_KEY',
    'COMPOSE_PORTS_MISMATCH',
    'COMPOSE_DERIVED_PATH_CONFLICT',
    'COMPOSE_DERIVED_REGENERATION_FAILED',
    'COMPOSE_DERIVED_WRITE_FAILED',
    'COMPOSE_DERIVED_NOT_IGNORED',
    'GIT_LOCAL_EXCLUDE_FAILED',
    'sandbox.pre_start',
    'sandbox.allow_mutable_images',
    'SANDBOX_PRE_START_FAILED',
    'SANDBOX_IMAGE_POLICY_VIOLATION',
  ]) {
    assert.ok(readme.includes(token), `README.md is missing token: ${token}`);
  }
  assert.ok(readme.includes('skills/sowa-config/references/schema.md'));
  assert.ok(readme.includes('skills/sowa-config/references/assessment.md'));
  assert.ok(readme.includes('explicit confirmation'));
  assert.match(readme, /Not verified/);
});

test('README avoids old compose token-migration and reserved-env instructions', () => {
  const readme = readRepoFile('README.md');
  const normalized = readme.replace(/\s+/g, ' ').toLowerCase();
  for (const phrase of COMPOSE_DOC_FORBIDDEN_PHRASES) {
    assert.equal(
      normalized.includes(phrase.replace(/\s+/g, ' ').toLowerCase()),
      false,
      `README.md contains forbidden phrase: ${phrase}`,
    );
  }
});
