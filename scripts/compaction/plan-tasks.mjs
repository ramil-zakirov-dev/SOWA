import fs from 'node:fs';
import path from 'node:path';

export const SMALL_PLAN_MAX_TASKS = 2;

const isNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0;

export function countPlanTasks(root, planPath) {
  if (!isNonEmptyString(root)) {
    throw new Error('countPlanTasks requires a non-empty repository root path');
  }
  if (!isNonEmptyString(planPath)) {
    throw new Error('countPlanTasks requires a non-empty plan path');
  }

  const resolvedPath = path.resolve(root, ...planPath.split('/'));
  let content;
  try {
    content = fs.readFileSync(resolvedPath, 'utf8');
  } catch {
    return null;
  }

  const matches = content.match(/^### Task \d+:/gm);
  return matches ? matches.length : 0;
}

export function shouldSkipPlanCompaction(taskCount) {
  return (
    Number.isInteger(taskCount) &&
    taskCount >= 1 &&
    taskCount <= SMALL_PLAN_MAX_TASKS
  );
}
