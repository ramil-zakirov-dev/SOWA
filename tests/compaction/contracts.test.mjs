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

const readRepoFile = (relPath) =>
  fs.readFileSync(path.join(REPO_ROOT, ...relPath.split('/')), 'utf8');

const normalize = (text) => text.replace(/\s+/g, ' ').trim();

const sectionBetween = (text, startHeading, nextHeading) => {
  const start = text.indexOf(startHeading);
  assert.ok(start >= 0, `missing heading: ${startHeading}`);
  const end = nextHeading ? text.indexOf(nextHeading, start + startHeading.length) : -1;
  return text.slice(start, end === -1 ? undefined : end);
};

const makeFixtureRoot = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sowa-compaction-contracts-'));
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

test('workflow rules include compaction gate tokens and stop-gate prohibitions', () => {
  const workflow = readRepoFile('rules/workflow.md');
  for (const token of ['sowa_compact', 'plan_ready', 'slice_pass']) {
    assert.ok(workflow.includes(token), `rules/workflow.md is missing required token: ${token}`);
  }

  const section5 = normalize(sectionBetween(workflow, '## 5.', '## 6.'));
  assert.ok(section5.includes('sowa_compact'));
  assert.ok(section5.includes('plan_ready'));
  assert.ok(section5.includes('compaction is skipped for a 1-2 task plan'));
  assert.ok(section5.includes('plan-executor'));
  assert.ok(section5.includes('plugin-injected new turn'));
  assert.ok(section5.includes('same session'));
  assert.ok(!section5.includes('inline'), 'section 5 must not keep the 1-2 inline route');
  assert.match(
    section5,
    /Do not call `executing-plans`, `subagent-driven-development`, `plan-executor`, or `task-verifier` in the same turn\./,
  );
  assert.match(section5, /Execution never begins in the `writing-plans` turn\./);
  assert.ok(
    section5.indexOf('sowa_compact') < section5.indexOf('Report only'),
    'section 5 must call sowa_compact before the stop-gate report',
  );
  assert.match(section5, /repository-relative plan path/);
  assert.match(section5, /directive returned by `sowa_compact`/);
  assert.match(section5, /plugin-injected new turn after compaction/);

  const section6 = normalize(sectionBetween(workflow, '## 6.', '## 7.'));
  assert.ok(section6.includes('slice_pass'));
  assert.ok(section6.includes('stage_id'));
  assert.ok(section6.includes('slice_id'));
  assert.ok(section6.includes('next_slice_id'));
  assert.ok(section6.includes('docs/superpowers/stages/'));
  assert.ok(
    section6.indexOf('sowa_slice_close') >= 0 &&
      section6.indexOf('sowa_slice_close') < section6.indexOf('sowa_compact'),
    'section 6 must call sowa_slice_close before sowa_compact',
  );
  assert.match(section6, /unconditionally/i);
  assert.match(section6, /without scheduling compaction/);
  assert.match(section6, /next slice/i);
  assert.match(section6, /last slice/i);
  assert.match(section6, /(?:no stage framing|without stage framing)/i);
  assert.match(section6, /ambiguous/i);
  assert.match(section6, /do not call `sowa_compact`/);
  assert.match(section6, /directive returned by `sowa_compact`/);
  assert.match(section6, /default execution route is `plan-executor` per task/i);
  assert.match(section6, /owner explicitly overrides the route to inline execution/i);
  assert.match(section6, /verify each task via `task-verifier`/i);
  assert.match(section6, /final slice verification[\s\S]*`slice-verifier`/i);
  assert.ok(
    !/compaction\.mode|execution\.auto_start/.test(section6),
    'section 6 must stay config-independent',
  );
  assert.ok(!/\b(manual|auto|off)\b/i.test(section6), 'section 6 must not mention mode names');
  assert.ok(!/automatic/i.test(section6), 'section 6 must not describe automatic mechanics');

  const section7 = normalize(sectionBetween(workflow, '## 7.'));
  assert.match(
    section7,
    /auto-start turn[\s\S]*?sowa_slice_start[\s\S]*?repository-relative spec and plan paths before executing any task/,
  );
  assert.match(section7, /sowa_plan_accept/);
  assert.match(section7, /plan accept --spec <spec> --plan <plan>/);
  assert.match(section7, /always commits the spec and plan markdown path-scoped/i);
  assert.match(section7, /whether compaction ran or was skipped/i);

  assert.ok(!workflow.includes('compaction.mode'), 'workflow text must stay mode-independent');
  assert.ok(!workflow.includes('execution.auto_start'), 'workflow text must stay mode-independent');
});

test('README documents compaction and execution configuration and repository shapes', () => {
  const readme = normalize(readRepoFile('README.md'));

  for (const token of [
    'compaction.mode',
    'manual',
    'auto',
    'off',
    'compaction.method',
    'execution.auto_start',
    'sowa_compact',
    'plan_ready',
    'slice_pass',
    'codemode: false',
    'Not verified',
  ]) {
    assert.ok(readme.includes(token), `README.md is missing required token: ${token}`);
  }

  assert.ok(
    readme.includes(
      'Defaults: `compaction.mode: "manual"`, `compaction.method: "host"`, `execution.auto_start: false`.',
    ),
    'README must document configuration defaults',
  );
  assert.ok(
    readme.includes('`execution.auto_start: true` requires `compaction.mode: "auto"`'),
    'README must document the auto_start dependency',
  );
  assert.match(readme, /host compaction pipeline owns/i);
  assert.match(readme, /non-git directory/i);
  assert.match(readme, /isolation disabled/i);
  assert.match(readme, /worktree isolation enabled/i);
  assert.match(readme, /sowa_plan_accept/);
  assert.match(readme, /commits the spec and plan markdown path-scoped/i);
  assert.ok(
    readme.includes(
      'owner plan-approval and route-override pause is removed only when `execution.auto_start: true`',
    ),
    'README must state when plan approval and route override are removed',
  );
  assert.ok(
    readme.includes('`sowa_slice_close` before `sowa_compact` with gate `slice_pass`'),
    'README must document slice close before compaction ordering',
  );
  assert.ok(
    readme.includes('`slice_pass` requires `stage_id`, `slice_id`, and `next_slice_id`'),
    'README must document required slice_pass context fields',
  );
  assert.match(
    readme,
    /only invoked when the stage framing Slice Map lists a next slice/i,
  );
  assert.match(readme, /last slice/i);
  assert.match(readme, /no stage framing/i);
  assert.match(readme, /ambiguous stage framing/i);
  assert.match(readme, /injects one prompt[\s\S]*brainstorming and deep exploration/i);
  assert.match(readme, /applies only to the `plan_ready` gate/i);
  assert.match(readme, /unconditionally after `slice-verifier` returns `PASS`/i);
  assert.match(readme, /before the next-slice branch/i);
  assert.match(readme, /never starts plan execution or slice start directly/i);
  assert.match(readme, /Live OpenCode V2 host behavior/);
  assert.match(readme, /never requests compaction or starts execution itself/);

  assert.ok(
    readme.includes('For a 1-2 task plan, plan-gate compaction is skipped.'),
    'README must document the small-plan compaction skip',
  );
  assert.ok(
    readme.includes('^### Task \\d+:'),
    'README must document the task-heading pattern',
  );
  assert.ok(
    readme.includes('The default execution route is `plan-executor` per task for every plan size.'),
    'README must document the default execution route for every plan size',
  );
  assert.match(readme, /fail-safe/i);
  assert.match(readme, /0 tasks[\s\S]*3 or more tasks[\s\S]*read failure/i);
  assert.match(readme, /without compaction/i);
  assert.ok(readme.includes('skip pending'), 'README must document the skip pending gate');
  assert.ok(
    readme.includes('`skipCompaction`'),
    'README must document the pending skipCompaction field',
  );
  assert.match(readme, /skip-aware directive/i);
  assert.match(readme, /`canAutomate\(\)`/);
  assert.ok(
    readme.includes('no task-count route selection'),
    'README must state that task count does not select the route',
  );
  assert.match(
    readme,
    /Live OpenCode V2 host behavior[\s\S]*skip-compaction/i,
    'README must include skip-compaction prompt injection in the live-host caveat',
  );
  assert.ok(
    !/1-2 tasks?.*inline/i.test(readme),
    'README must not claim that 1-2 tasks run inline',
  );
  assert.ok(
    !/route.*by task count/i.test(readme),
    'README must not claim that task count selects the route',
  );
});

test('checkContracts requires compaction workflow tokens in a fixture root', (t) => {
  for (const token of [
    'sowa_compact',
    'plan_ready',
    'slice_pass',
    'stage_id',
    'slice_id',
    'next_slice_id',
    'docs/superpowers/stages/',
  ]) {
    const fixture = makeFixtureRoot(t);
    const workflowPath = path.join(fixture, 'rules', 'workflow.md');
    const workflow = fs.readFileSync(workflowPath, 'utf8');
    assert.ok(workflow.includes(token), `repository workflow must contain ${token}`);
    fs.writeFileSync(workflowPath, workflow.split(token).join(''), 'utf8');

    const errors = checkContracts({ root: fixture });
    assert.ok(
      errors.some(
        (error) => error.includes('rules/workflow.md') && error.includes(token),
      ),
      `expected missing compaction token error for ${token}, got: ${JSON.stringify(errors)}`,
    );
  }
});
