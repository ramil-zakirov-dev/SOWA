import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkContracts } from '../../scripts/check-contracts.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CHECK_SCRIPT = path.join(REPO_ROOT, 'scripts', 'check-contracts.mjs');

const WORKFLOW_REQUIRED_TOKENS = [
  '{{SOWA_CLI}}',
  'sowa_plan_accept',
  'plan accept',
  'sowa_slice_start',
  'sowa_slice_resume',
  'sowa_slice_close',
  'sowa_slice_abort',
  'sowa_slice_discard',
  'sowa_slice_recover',
  'sowa_slice_status',
  'slice exec',
  '.worktrees/<slice-id>',
  "dirty beyond the current slice's new untracked spec and plan",
  'only after `slice-verifier` returns `PASS`',
  'no isolation tool has side effects',
];

const ISOLATION_AGENTS = ['plan-executor', 'task-verifier', 'slice-verifier'];
const AGENT_REQUIRED_TOKENS = ['{{SOWA_CLI}}', 'slice exec'];

const readRepoFile = (relPath) =>
  fs.readFileSync(path.join(REPO_ROOT, ...relPath.split('/')), 'utf8');

const makeFixtureRoot = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sowa-contracts-'));
  t.after(() =>
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  );
  const agentsDir = path.join(dir, 'agents');
  const rulesDir = path.join(dir, 'rules');
  fs.mkdirSync(agentsDir, { recursive: true });
  fs.mkdirSync(rulesDir, { recursive: true });
  for (const entry of fs.readdirSync(path.join(REPO_ROOT, 'agents'))) {
    if (!entry.endsWith('.md')) continue;
    fs.copyFileSync(path.join(REPO_ROOT, 'agents', entry), path.join(agentsDir, entry));
  }
  fs.copyFileSync(
    path.join(REPO_ROOT, 'rules', 'workflow.md'),
    path.join(rulesDir, 'workflow.md'),
  );
  fs.cpSync(path.join(REPO_ROOT, 'skills'), path.join(dir, 'skills'), { recursive: true });
  return dir;
};

test('check-contracts CLI exits 0 on the repository', () => {
  const result = spawnSync(process.execPath, [CHECK_SCRIPT], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /sowa check-contracts: ok/);
});

test('workflow rules include the required isolation contract tokens', () => {
  const workflow = readRepoFile('rules/workflow.md');
  for (const token of WORKFLOW_REQUIRED_TOKENS) {
    assert.ok(
      workflow.includes(token),
      `rules/workflow.md is missing required token: ${token}`,
    );
  }
  for (const existingToken of [
    '## Verification Plan',
    'in-place',
    'no changes',
    'initial section',
  ]) {
    assert.ok(
      workflow.includes(existingToken),
      `rules/workflow.md lost existing token: ${existingToken}`,
    );
  }
});

test('isolation agent prompts include the SOWA CLI wrapper and slice exec tokens', () => {
  for (const id of ISOLATION_AGENTS) {
    const raw = readRepoFile(`agents/${id}.md`);
    for (const token of AGENT_REQUIRED_TOKENS) {
      assert.ok(raw.includes(token), `agents/${id}.md is missing required token: ${token}`);
    }
  }
});

test('.gitignore ignores the worktrees directory', () => {
  const gitignore = readRepoFile('.gitignore');
  assert.ok(
    gitignore.split(/\r?\n/).includes('.worktrees/'),
    '.gitignore must include .worktrees/',
  );
});

test('README documents opt-in slice isolation disabled by default', () => {
  const readme = readRepoFile('README.md');
  assert.ok(readme.includes('.sowa/config.json'), 'README must mention .sowa/config.json');
  assert.match(readme, /opt-in/i);
  assert.ok(readme.includes('enabled: false'), 'README must mention disabled config');
  assert.ok(readme.includes('unchanged'), 'README must state default behavior is unchanged');
  assert.ok(readme.includes('sowa_plan_accept'), 'README must document plan acceptance docs commit');
  assert.ok(readme.includes('plan accept'), 'README must document the plan accept CLI');
  assert.match(readme, /commit.*spec and plan.*path-scoped/i);
});

test('checkContracts returns no errors for the repository', () => {
  const defaultErrors = checkContracts();
  assert.ok(Array.isArray(defaultErrors), 'checkContracts must return an array of errors');
  assert.deepEqual(defaultErrors, []);

  const errors = checkContracts({ root: REPO_ROOT });
  assert.ok(Array.isArray(errors), 'checkContracts must return an array of errors');
  assert.deepEqual(errors, []);
});

test('checkContracts reports a missing workflow token in a fixture root', (t) => {
  const fixture = makeFixtureRoot(t);
  const workflowPath = path.join(fixture, 'rules', 'workflow.md');
  const workflow = fs.readFileSync(workflowPath, 'utf8');
  assert.ok(workflow.includes('{{SOWA_CLI}}'));
  fs.writeFileSync(workflowPath, workflow.split('{{SOWA_CLI}}').join(''), 'utf8');

  const errors = checkContracts({ root: fixture });
  assert.ok(Array.isArray(errors));
  assert.ok(
    errors.some(
      (error) => error.includes('rules/workflow.md') && error.includes('{{SOWA_CLI}}'),
    ),
    `expected missing workflow token error, got: ${JSON.stringify(errors)}`,
  );
});

test('checkContracts reports a missing agent token in a fixture root', (t) => {
  const fixture = makeFixtureRoot(t);
  const agentPath = path.join(fixture, 'agents', 'plan-executor.md');
  const raw = fs.readFileSync(agentPath, 'utf8');
  assert.ok(raw.includes('slice exec'));
  fs.writeFileSync(agentPath, raw.split('slice exec').join(''), 'utf8');

  const errors = checkContracts({ root: fixture });
  assert.ok(Array.isArray(errors));
  assert.ok(
    errors.some(
      (error) => error.includes('agents/plan-executor.md') && error.includes('slice exec'),
    ),
    `expected missing agent token error, got: ${JSON.stringify(errors)}`,
  );
});
