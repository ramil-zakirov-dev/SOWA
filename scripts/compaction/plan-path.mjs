import fs from 'node:fs';
import path from 'node:path';

const isNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0;

const resolveRepositoryRootPath = (root) => {
  if (!isNonEmptyString(root)) {
    throw new Error('normalizePlanPath requires a non-empty absolute repository root path');
  }
  if (root.includes('\0')) {
    throw new Error('Repository root path must not contain NUL bytes');
  }
  if (!path.isAbsolute(root)) {
    throw new Error(`Repository root must be an absolute path: "${root}"`);
  }

  const resolved = path.resolve(root);
  let stats;
  try {
    stats = fs.statSync(resolved);
  } catch (err) {
    throw new Error(
      `Repository root does not exist or is not a directory: "${resolved}" (${err.message})`,
    );
  }
  if (!stats.isDirectory()) {
    throw new Error(`Repository root is not a directory: "${resolved}"`);
  }
  return resolved;
};

const normalizeRelativePlanPath = (planPath) => {
  if (!isNonEmptyString(planPath)) {
    throw new Error('Plan path must be a non-empty repository-relative path');
  }
  if (planPath.includes('\0')) {
    throw new Error('Plan path must not contain NUL bytes');
  }
  if (
    planPath.startsWith('/') ||
    planPath.startsWith('\\') ||
    /^[A-Za-z]:/.test(planPath)
  ) {
    throw new Error(`Plan path must be repository-relative, not absolute: "${planPath}"`);
  }

  const withPosixSeparators = planPath.replace(/\\/g, '/');
  if (withPosixSeparators.startsWith('/') || /^[A-Za-z]:/.test(withPosixSeparators)) {
    throw new Error(`Plan path must be repository-relative, not absolute: "${planPath}"`);
  }

  let stripped = withPosixSeparators;
  while (stripped.startsWith('./')) {
    stripped = stripped.slice(2);
  }

  const segments = [];
  for (const segment of stripped.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      throw new Error(`Plan path must not contain ".." segments: "${planPath}"`);
    }
    segments.push(segment);
  }

  if (segments.length === 0) {
    throw new Error(`Plan path must identify a file: "${planPath}"`);
  }

  return segments.join('/');
};

const isContained = (root, candidate) => {
  const relative = path.relative(root, candidate);
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
};

export function normalizePlanPath(root, planPath) {
  const resolvedRoot = resolveRepositoryRootPath(root);
  const normalized = normalizeRelativePlanPath(planPath);
  const candidate = path.resolve(resolvedRoot, ...normalized.split('/'));

  if (!isContained(resolvedRoot, candidate)) {
    throw new Error(`Plan path resolves outside the repository root: "${planPath}"`);
  }

  let stats;
  try {
    stats = fs.statSync(candidate);
  } catch (err) {
    throw new Error(`Plan path does not exist: "${normalized}" (${err.message})`);
  }
  if (!stats.isFile()) {
    throw new Error(`Plan path must resolve to a regular file: "${normalized}"`);
  }

  let realRoot;
  let realCandidate;
  try {
    realRoot = fs.realpathSync(resolvedRoot);
    realCandidate = fs.realpathSync(candidate);
  } catch (err) {
    throw new Error(`Failed to resolve plan path "${normalized}": ${err.message}`);
  }

  if (!isContained(realRoot, realCandidate)) {
    throw new Error(
      `Plan path resolves outside the repository root through a symlink: "${normalized}"`,
    );
  }

  return normalized;
}
