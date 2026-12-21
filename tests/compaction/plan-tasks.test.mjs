import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SMALL_PLAN_MAX_TASKS,
  countPlanTasks,
  shouldSkipPlanCompaction,
} from '../../scripts/compaction/plan-tasks.mjs';

const PLAN_PATH = 'docs/superpowers/plans/plan.md';

const makeTempRoot = (t, prefix = 'sowa-plan-tasks-') => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const writePlan = (root, relativePath, content) => {
  const filePath = path.join(root, ...relativePath.split('/'));
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
};

test('SMALL_PLAN_MAX_TASKS is 2', () => {
  assert.equal(SMALL_PLAN_MAX_TASKS, 2);
});

test('countPlanTasks counts task headings', (t) => {
  const root = makeTempRoot(t);
  writePlan(root, PLAN_PATH, '# Plan\n\n### Task 1: A\n');
  assert.equal(countPlanTasks(root, PLAN_PATH), 1);

  writePlan(root, PLAN_PATH, '# Plan\n\n### Task 1: A\n\n### Task 2: B\n');
  assert.equal(countPlanTasks(root, PLAN_PATH), 2);

  writePlan(
    root,
    PLAN_PATH,
    '# Plan\n\n### Task 1: A\n\n### Task 2: B\n\n### Task 3: C\n',
  );
  assert.equal(countPlanTasks(root, PLAN_PATH), 3);

  writePlan(root, PLAN_PATH, '# Plan\n\nNo task headings here.\n');
  assert.equal(countPlanTasks(root, PLAN_PATH), 0);
});

test('countPlanTasks handles heading edge cases', (t) => {
  const root = makeTempRoot(t);
  writePlan(root, PLAN_PATH, '# Plan\r\n\r\n### Task 1: A\r\n\r\n### Task 2: B\r\n');
  assert.equal(countPlanTasks(root, PLAN_PATH), 2);

  writePlan(root, PLAN_PATH, '### Task 12: X\n');
  assert.equal(countPlanTasks(root, PLAN_PATH), 1);

  writePlan(root, PLAN_PATH, '  ### Task 1: X\n');
  assert.equal(countPlanTasks(root, PLAN_PATH), 0);

  writePlan(
    root,
    PLAN_PATH,
    '### Task\n### Task: X\n### Task one: X\n### Task 1\n',
  );
  assert.equal(countPlanTasks(root, PLAN_PATH), 0);

  writePlan(root, PLAN_PATH, '### Task 1: A\n\n### Task 1: duplicate number\n');
  assert.equal(countPlanTasks(root, PLAN_PATH), 2);
});

test('countPlanTasks returns null when the plan cannot be read', (t) => {
  const root = makeTempRoot(t);
  writePlan(root, 'docs/superpowers/plans/other.md', '# Plan\n');

  assert.equal(countPlanTasks(root, 'docs/superpowers/plans/missing.md'), null);
  assert.equal(countPlanTasks(root, 'docs/superpowers/plans'), null);
  assert.equal(countPlanTasks(root, 'docs/superpowers/plans/other.md'), 0);
});

test('countPlanTasks rejects empty and non-string arguments', (t) => {
  const root = makeTempRoot(t);

  assert.throws(() => countPlanTasks('', PLAN_PATH), Error);
  assert.throws(() => countPlanTasks('   ', PLAN_PATH), Error);
  assert.throws(() => countPlanTasks(root, ''), Error);
  assert.throws(() => countPlanTasks(root, '   '), Error);
  assert.throws(() => countPlanTasks(null, PLAN_PATH), Error);
  assert.throws(() => countPlanTasks(root, null), Error);
});

test('shouldSkipPlanCompaction skips only counts of 1 or 2', () => {
  assert.equal(shouldSkipPlanCompaction(1), true);
  assert.equal(shouldSkipPlanCompaction(2), true);

  for (const value of [0, 3, 4, null, undefined, '1', 1.5]) {
    assert.equal(
      shouldSkipPlanCompaction(value),
      false,
      `expected false for ${JSON.stringify(value)}`,
    );
  }
});
