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

const normalizeRelativeFilePath = (filePath, label) => {
  if (!isNonEmptyString(filePath)) {
    throw new Error(`${label} must be a non-empty repository-relative path`);
  }
  if (filePath.includes('\0')) {
    throw new Error(`${label} must not contain NUL bytes`);
  }
  if (
    filePath.startsWith('/') ||
    filePath.startsWith('\\') ||
    /^[A-Za-z]:/.test(filePath)
  ) {
    throw new Error(`${label} must be repository-relative, not absolute: "${filePath}"`);
  }

  const withPosixSeparators = filePath.replace(/\\/g, '/');
  if (withPosixSeparators.startsWith('/') || /^[A-Za-z]:/.test(withPosixSeparators)) {
    throw new Error(`${label} must be repository-relative, not absolute: "${filePath}"`);
  }

  let stripped = withPosixSeparators;
  while (stripped.startsWith('./')) {
    stripped = stripped.slice(2);
  }

  const segments = [];
  for (const segment of stripped.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      throw new Error(`${label} must not contain ".." segments: "${filePath}"`);
    }
    segments.push(segment);
  }

  if (segments.length === 0) {
    throw new Error(`${label} must identify a file: "${filePath}"`);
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

export function normalizeRepositoryFilePath(root, filePath, label = 'File path') {
  const resolvedRoot = resolveRepositoryRootPath(root);
  const normalized = normalizeRelativeFilePath(filePath, label);
  const candidate = path.resolve(resolvedRoot, ...normalized.split('/'));

  if (!isContained(resolvedRoot, candidate)) {
    throw new Error(`${label} resolves outside the repository root: "${filePath}"`);
  }

  let stats;
  try {
    stats = fs.statSync(candidate);
  } catch (err) {
    throw new Error(`${label} does not exist: "${normalized}" (${err.message})`);
  }
  if (!stats.isFile()) {
    throw new Error(`${label} must resolve to a regular file: "${normalized}"`);
  }

  let realRoot;
  let realCandidate;
  try {
    realRoot = fs.realpathSync(resolvedRoot);
    realCandidate = fs.realpathSync(candidate);
  } catch (err) {
    throw new Error(`Failed to resolve ${label.toLowerCase()} "${normalized}": ${err.message}`);
  }

  if (!isContained(realRoot, realCandidate)) {
    throw new Error(
      `${label} resolves outside the repository root through a symlink: "${normalized}"`,
    );
  }

  return normalized;
}

export function normalizePlanPath(root, planPath) {
  return normalizeRepositoryFilePath(root, planPath, 'Plan path');
}
