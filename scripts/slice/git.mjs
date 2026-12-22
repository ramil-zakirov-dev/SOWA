import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { SliceError } from './errors.mjs';

const SLICE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/;
const SHA_PATTERN = /^[0-9a-f]{40,64}$/;
const MAX_BUFFER = 16 * 1024 * 1024;

const assertNonEmptyString = (value, message, code = 'GIT_INVALID_ARGS', details) => {
  if (typeof value !== 'string' || value.trim().length === 0 || value.includes('\0')) {
    throw new SliceError(message, { code, details });
  }
  return value;
};

const assertRoot = (value, fnName) => {
  assertNonEmptyString(value, `${fnName} requires a repository root path`, 'GIT_INVALID_ARGS');
  return path.resolve(value);
};

const assertBackupDir = (value, fnName) => {
  assertNonEmptyString(
    value,
    `${fnName} requires a backup directory path`,
    'GIT_INVALID_ARGS',
  );
  if (!path.isAbsolute(value)) {
    throw new SliceError(`${fnName} requires an absolute backup directory path`, {
      code: 'GIT_INVALID_ARGS',
      details: { backupDir: value },
    });
  }
  const resolved = path.resolve(value);
  const parsed = path.parse(resolved);
  if (
    resolved === parsed.root ||
    resolved === path.resolve('.') ||
    resolved === path.resolve(os.homedir())
  ) {
    throw new SliceError(`${fnName} refuses unsafe backup directory "${resolved}"`, {
      code: 'GIT_INVALID_ARGS',
      details: { backupDir: resolved },
    });
  }
  return resolved;
};

const assertSliceId = (sliceId) => {
  if (typeof sliceId !== 'string' || !SLICE_ID_PATTERN.test(sliceId)) {
    throw new SliceError(`Invalid slice id "${String(sliceId)}"`, {
      code: 'INVALID_SLICE_ID',
      details: { sliceId },
    });
  }
  return sliceId;
};

const assertRevision = (value, label) => {
  assertNonEmptyString(value, `${label} requires a revision`, 'GIT_INVALID_ARGS');
  if (value.startsWith('-') || /\s/.test(value)) {
    throw new SliceError(`${label} revision "${value}" is invalid`, {
      code: 'GIT_INVALID_ARGS',
      details: { revision: value },
    });
  }
  return value;
};

const stripTrailingNewline = (value) => value.replace(/\r?\n$/, '');

const spawnGit = (cwd, args, extraEnv = {}) => {
  const result = childProcess.spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: MAX_BUFFER,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...extraEnv },
  });
  if (result.error) {
    throw new SliceError(
      `Failed to run git ${args.join(' ')} in "${cwd}": ${result.error.message}`,
      {
        code: 'GIT_SPAWN_FAILED',
        details: { cwd, args, error: result.error.message },
      },
    );
  }
  return result;
};

const gitError = (result, cwd, args) => {
  const stderr = (result.stderr ?? '').trim();
  const stdout = (result.stdout ?? '').trim();
  const detail = stderr || stdout;
  return new SliceError(
    `git ${args.join(' ')} failed in "${cwd}" (exit ${result.status})${detail ? `: ${detail}` : ''}`,
    {
      code: 'GIT_COMMAND_FAILED',
      details: { cwd, args, status: result.status, stderr, stdout },
    },
  );
};

const runGit = (cwd, args, extraEnv = {}) => {
  const result = spawnGit(cwd, args, extraEnv);
  if (result.status !== 0) {
    throw gitError(result, cwd, args);
  }
  return result;
};

const parseSha = (raw, context) => {
  const sha = stripTrailingNewline(raw).trim();
  if (!SHA_PATTERN.test(sha)) {
    throw new SliceError(`Unexpected git object id from ${context}: "${sha}"`, {
      code: 'GIT_INVALID_OUTPUT',
      details: { context, value: sha },
    });
  }
  return sha;
};

const normalizeRepoPath = (rootAbs, relPath, label) => {
  if (typeof relPath !== 'string' || relPath.trim().length === 0 || relPath.includes('\0')) {
    throw new SliceError(`${label} must be a non-empty repository-relative path`, {
      code: 'GIT_INVALID_PATH',
      details: { path: relPath },
    });
  }
  if (
    path.posix.isAbsolute(relPath) ||
    path.win32.isAbsolute(relPath) ||
    /^[A-Za-z]:/.test(relPath)
  ) {
    throw new SliceError(`${label} "${relPath}" must be repository-relative`, {
      code: 'GIT_INVALID_PATH',
      details: { path: relPath },
    });
  }
  const abs = path.resolve(rootAbs, relPath);
  const relative = path.relative(rootAbs, abs);
  if (
    !relative ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new SliceError(`${label} "${relPath}" escapes the repository root`, {
      code: 'GIT_PATH_ESCAPE',
      details: { path: relPath, root: rootAbs },
    });
  }
  return { abs, rel: relative.split(path.sep).join('/') };
};

const LOCAL_EXCLUDE_BEGIN = '# >>> sowa derived compose >>>';
const LOCAL_EXCLUDE_END = '# <<< sowa derived compose <<<';

const localExcludeError = (message, details) =>
  new SliceError(message, { code: 'GIT_LOCAL_EXCLUDE_FAILED', details });

const wrapLocalExcludeError = (message, err, details = {}) => {
  if (
    err instanceof SliceError &&
    (err.code === 'GIT_LOCAL_EXCLUDE_FAILED' || err.code === 'LOCK_TIMEOUT')
  ) {
    return err;
  }
  const reason = err instanceof Error ? err.message : String(err);
  return new SliceError(`${message}: ${reason}`, {
    code: 'GIT_LOCAL_EXCLUDE_FAILED',
    details: {
      ...details,
      ...(err instanceof SliceError ? { causeCode: err.code } : {}),
    },
  });
};

const assertDerivedExcludePath = (value, fnName) => {
  const fail = (reason) => {
    throw localExcludeError(`${fnName} requires a canonical repository-relative POSIX path: ${reason}`, {
      path: value,
    });
  };
  if (typeof value !== 'string' || value.length === 0) {
    fail('path must be a non-empty string');
  }
  if (/[\0\r\n]/.test(value)) {
    fail('path must not contain NUL, CR, or LF');
  }
  if (value.includes('\\')) {
    fail('path must not contain backslashes');
  }
  if (
    value.startsWith('/') ||
    path.posix.isAbsolute(value) ||
    path.win32.isAbsolute(value) ||
    /^[A-Za-z]:/.test(value)
  ) {
    fail('path must be repository-relative');
  }
  const segments = value.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    fail('path must not contain empty, "." or ".." segments');
  }
  return value;
};

const escapeGitignorePath = (relPath) => {
  const trailingSpaceStart = relPath.replace(/ +$/, '').length;
  let escaped = '';
  for (let i = 0; i < relPath.length; i += 1) {
    const ch = relPath[i];
    if (ch === '\\' || ch === '*' || ch === '?' || ch === '[' || ch === ']') {
      escaped += `\\${ch}`;
    } else if ((ch === '#' || ch === '!') && i === 0) {
      escaped += `\\${ch}`;
    } else if (ch === ' ' && i >= trailingSpaceStart) {
      escaped += '\\ ';
    } else {
      escaped += ch;
    }
  }
  return escaped;
};

const formatExcludeEntry = (relPath) => `/${escapeGitignorePath(relPath)}`;

const parseLineRecords = (text) => {
  const lines = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== '\n') continue;
    const hasCr = i > start && text[i - 1] === '\r';
    lines.push({
      content: text.slice(start, hasCr ? i - 1 : i),
      ending: hasCr ? '\r\n' : '\n',
    });
    start = i + 1;
  }
  if (start < text.length) {
    lines.push({ content: text.slice(start), ending: '' });
  }
  return lines;
};

const renderLineRecords = (lines) =>
  lines.map((line) => `${line.content}${line.ending}`).join('');

const findManagedExcludeBlock = (lines) => {
  let start = -1;
  let end = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const { content } = lines[i];
    if (content === LOCAL_EXCLUDE_BEGIN) {
      if (start !== -1) {
        throw localExcludeError('Git exclude contains duplicate managed block start markers');
      }
      start = i;
    } else if (content === LOCAL_EXCLUDE_END) {
      if (start === -1 || end !== -1) {
        throw localExcludeError('Git exclude contains an unmatched managed block end marker');
      }
      end = i;
    }
  }
  if (start === -1) return null;
  if (end === -1) {
    throw localExcludeError('Git exclude contains an incomplete managed block');
  }
  return { start, end };
};

const buildManagedBlockLines = (entries) =>
  [LOCAL_EXCLUDE_BEGIN, ...[...new Set(entries)].sort(), LOCAL_EXCLUDE_END].map(
    (content) => ({ content, ending: '\n' }),
  );

const readExcludeFile = (excludePath) => {
  try {
    return fs.readFileSync(excludePath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw wrapLocalExcludeError(
      `Failed to read git exclude file "${excludePath}"`,
      err,
      { excludePath },
    );
  }
};

const writeExcludeFileAtomic = (excludePath, content) => {
  const dir = path.dirname(excludePath);
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (err) {
    throw wrapLocalExcludeError(
      `Failed to create git exclude directory "${dir}"`,
      err,
      { excludePath, dir },
    );
  }
  const tempPath = path.join(
    dir,
    `.${path.basename(excludePath)}.${process.pid}.${Date.now()}.${Math.random()
      .toString(16)
      .slice(2)}.tmp`,
  );
  try {
    fs.writeFileSync(tempPath, content, { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(tempPath, excludePath);
  } catch (err) {
    try {
      fs.unlinkSync(tempPath);
    } catch {
    }
    throw wrapLocalExcludeError(
      `Failed to write git exclude file "${excludePath}"`,
      err,
      { excludePath },
    );
  }
};

const blockEntries = (lines, block) =>
  lines
    .slice(block.start + 1, block.end)
    .map((line) => line.content)
    .filter((content) => content.length > 0);

const normalizeRepoPathList = (
  paths,
  rootAbs,
  label,
  { allowEmpty = false, dedupe = false } = {},
) => {
  if (!Array.isArray(paths) || (!allowEmpty && paths.length === 0)) {
    throw new SliceError(
      `${label} requires ${allowEmpty ? 'an array' : 'a non-empty array'} of repository-relative paths`,
      { code: 'GIT_INVALID_PATH' },
    );
  }
  const normalized = [];
  const seen = new Set();
  for (const relPath of paths) {
    const item = normalizeRepoPath(rootAbs, relPath, label);
    if (seen.has(item.rel)) {
      if (dedupe) continue;
      throw new SliceError(`${label} contains duplicate path "${item.rel}"`, {
        code: 'GIT_INVALID_PATH',
        details: { path: item.rel },
      });
    }
    seen.add(item.rel);
    normalized.push(item);
  }
  return normalized;
};

const isPathInside = (parent, child) => {
  const relative = path.relative(parent, child);
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
};

const isPathInsideOrEqual = (parent, child) => {
  const relative = path.relative(parent, child);
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
};

const getRealRoot = (rootAbs, label) => {
  try {
    return fs.realpathSync(rootAbs);
  } catch (err) {
    throw new SliceError(`Failed to resolve ${label} "${rootAbs}": ${err.message}`, {
      code: 'GIT_PATH_RESOLVE_FAILED',
      details: { path: rootAbs },
    });
  }
};

const resolveExistingRegularFile = (rootAbs, rootReal, item, label) => {
  let stat;
  try {
    stat = fs.statSync(item.abs);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw new SliceError(`${label} "${item.rel}" is missing at "${item.abs}"`, {
        code: 'GIT_FILE_MISSING',
        details: { path: item.rel, abs: item.abs },
      });
    }
    throw new SliceError(`Failed to access ${label} "${item.rel}": ${err.message}`, {
      code: 'GIT_FILE_ACCESS_FAILED',
      details: { path: item.rel, abs: item.abs },
    });
  }
  if (!stat.isFile()) {
    throw new SliceError(`${label} "${item.rel}" is not a regular file`, {
      code: 'GIT_NOT_REGULAR_FILE',
      details: { path: item.rel, abs: item.abs },
    });
  }
  let realPath;
  try {
    realPath = fs.realpathSync(item.abs);
  } catch (err) {
    throw new SliceError(`Failed to resolve ${label} "${item.rel}": ${err.message}`, {
      code: 'GIT_PATH_RESOLVE_FAILED',
      details: { path: item.rel, abs: item.abs },
    });
  }
  if (!isPathInside(rootReal, realPath)) {
    throw new SliceError(`${label} "${item.rel}" resolves outside the project root`, {
      code: 'GIT_PATH_ESCAPE',
      details: { path: item.rel, abs: item.abs, realPath },
    });
  }
  return { ...item, realPath };
};

const assertSafeWriteTarget = (rootAbs, rootReal, item, label) => {
  const parent = path.dirname(item.abs);
  let probe = parent;
  while (!fs.existsSync(probe)) {
    const next = path.dirname(probe);
    if (next === probe) break;
    probe = next;
  }
  let probeReal;
  try {
    probeReal = fs.realpathSync(probe);
  } catch (err) {
    throw new SliceError(
      `Failed to resolve ${label} destination "${item.abs}": ${err.message}`,
      {
        code: 'GIT_PATH_RESOLVE_FAILED',
        details: { path: item.rel, destination: item.abs },
      },
    );
  }
  if (!isPathInsideOrEqual(rootReal, probeReal)) {
    throw new SliceError(`${label} destination "${item.rel}" resolves outside the project root`, {
      code: 'GIT_PATH_ESCAPE',
      details: { path: item.rel, destination: item.abs, realPath: probeReal },
    });
  }
  if (fs.existsSync(item.abs)) {
    let targetReal;
    try {
      targetReal = fs.realpathSync(item.abs);
    } catch (err) {
      throw new SliceError(
        `Failed to resolve ${label} destination "${item.abs}": ${err.message}`,
        {
          code: 'GIT_PATH_RESOLVE_FAILED',
          details: { path: item.rel, destination: item.abs },
        },
      );
    }
    if (!isPathInsideOrEqual(rootReal, targetReal)) {
      throw new SliceError(`${label} destination "${item.rel}" resolves outside the project root`, {
        code: 'GIT_PATH_ESCAPE',
        details: { path: item.rel, destination: item.abs, realPath: targetReal },
      });
    }
  }
};

const copyFileIntoRoot = (rootAbs, rootReal, item, sourceAbs, label) => {
  const parent = path.dirname(item.abs);
  try {
    fs.mkdirSync(parent, { recursive: true });
  } catch (err) {
    throw new SliceError(
      `Failed to create ${label} directory for "${item.rel}": ${err.message}`,
      {
        code: 'GIT_COPY_FAILED',
        details: { path: item.rel, destination: item.abs },
      },
    );
  }
  let parentReal;
  try {
    parentReal = fs.realpathSync(parent);
  } catch (err) {
    throw new SliceError(
      `Failed to resolve ${label} destination directory for "${item.rel}": ${err.message}`,
      {
        code: 'GIT_PATH_RESOLVE_FAILED',
        details: { path: item.rel, destination: item.abs },
      },
    );
  }
  if (!isPathInsideOrEqual(rootReal, parentReal)) {
    throw new SliceError(`${label} destination "${item.rel}" resolves outside the project root`, {
      code: 'GIT_PATH_ESCAPE',
      details: { path: item.rel, destination: item.abs, realPath: parentReal },
    });
  }
  assertSafeWriteTarget(rootAbs, rootReal, item, label);
  try {
    fs.copyFileSync(sourceAbs, item.abs);
  } catch (err) {
    throw new SliceError(`Failed to copy "${item.rel}" to "${item.abs}": ${err.message}`, {
      code: 'GIT_COPY_FAILED',
      details: { path: item.rel, destination: item.abs, source: sourceAbs },
    });
  }
};

const branchExists = (rootAbs, branch) => {
  const args = ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`];
  const result = spawnGit(rootAbs, args);
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  throw gitError(result, rootAbs, args);
};

const listWorktreePaths = (rootAbs) => {
  const result = runGit(rootAbs, ['worktree', 'list', '--porcelain']);
  const paths = [];
  for (const line of result.stdout.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      paths.push(path.resolve(line.slice('worktree '.length)));
    }
  }
  return paths;
};

const samePath = (left, right) => {
  const a = path.resolve(left);
  const b = path.resolve(right);
  if (process.platform === 'win32') {
    return a.toLowerCase() === b.toLowerCase();
  }
  return a === b;
};

export function getGitCommonDir(root) {
  const rootAbs = assertRoot(root, 'getGitCommonDir');
  const result = runGit(rootAbs, ['rev-parse', '--git-common-dir']);
  const raw = stripTrailingNewline(result.stdout);
  if (raw.trim().length === 0) {
    throw new SliceError(
      `git rev-parse --git-common-dir returned an empty path for "${rootAbs}"`,
      { code: 'GIT_INVALID_OUTPUT', details: { root: rootAbs } },
    );
  }
  return path.resolve(rootAbs, raw);
}

export function resolveMainRoot(cwd) {
  const cwdAbs = assertRoot(cwd, 'resolveMainRoot');
  const result = runGit(cwdAbs, ['worktree', 'list', '--porcelain']);
  const line = result.stdout.split(/\r?\n/).find((entry) => entry.startsWith('worktree '));
  if (!line) {
    throw new SliceError(`git worktree list returned no worktree entries for "${cwdAbs}"`, {
      code: 'GIT_INVALID_OUTPUT',
      details: { cwd: cwdAbs },
    });
  }
  const raw = line.slice('worktree '.length);
  if (raw.trim().length === 0) {
    throw new SliceError(`git worktree list returned an empty main worktree path`, {
      code: 'GIT_INVALID_OUTPUT',
      details: { cwd: cwdAbs },
    });
  }
  return path.resolve(raw);
}

export function getHead(root) {
  const rootAbs = assertRoot(root, 'getHead');
  const result = runGit(rootAbs, ['rev-parse', '--verify', 'HEAD^{commit}']);
  return parseSha(result.stdout, `getHead(${rootAbs})`);
}

export function getCurrentBranch(root) {
  const rootAbs = assertRoot(root, 'getCurrentBranch');
  const args = ['symbolic-ref', '--quiet', '--short', 'HEAD'];
  const result = spawnGit(rootAbs, args);
  if (result.status === 0) {
    const branch = stripTrailingNewline(result.stdout).trim();
    if (branch.length === 0) {
      throw new SliceError(`git symbolic-ref returned an empty branch for "${rootAbs}"`, {
        code: 'GIT_INVALID_OUTPUT',
        details: { root: rootAbs },
      });
    }
    return branch;
  }
  if (result.status === 1) {
    throw new SliceError(`Repository "${rootAbs}" is on a detached HEAD`, {
      code: 'GIT_DETACHED_HEAD',
      details: { root: rootAbs },
    });
  }
  throw gitError(result, rootAbs, args);
}

export function getDirty(root) {
  const rootAbs = assertRoot(root, 'getDirty');
  const result = runGit(rootAbs, [
    'status',
    '--porcelain=v1',
    '-z',
    '--untracked-files=all',
  ]);
  const tokens = result.stdout.split('\0');
  const entries = [];
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index];
    index += 1;
    if (token === '') continue;
    if (token.length < 4 || token[2] !== ' ') {
      throw new SliceError(`Failed to parse git status entry "${token}"`, {
        code: 'GIT_STATUS_PARSE_FAILED',
        details: { entry: token },
      });
    }
    const status = token.slice(0, 2);
    const pathValue = token.slice(3);
    if (status.includes('R') || status.includes('C')) {
      if (index >= tokens.length) {
        throw new SliceError(`Failed to parse git rename entry "${token}"`, {
          code: 'GIT_STATUS_PARSE_FAILED',
          details: { entry: token },
        });
      }
      index += 1;
    }
    entries.push({ status, path: pathValue });
  }
  return entries;
}

export function isIgnored(root, relPath) {
  const rootAbs = assertRoot(root, 'isIgnored');
  const item = normalizeRepoPath(rootAbs, relPath, 'isIgnored path');
  const args = ['check-ignore', '-q', '--', item.rel];
  const result = spawnGit(rootAbs, args);
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  throw gitError(result, rootAbs, args);
}

export function isTrackedAtHead(root, relPath) {
  const rootAbs = assertRoot(root, 'isTrackedAtHead');
  const item = normalizeRepoPath(rootAbs, relPath, 'isTrackedAtHead path');
  const result = runGit(
    rootAbs,
    ['ls-tree', '-r', '-z', '--name-only', 'HEAD', '--', item.rel],
    { GIT_LITERAL_PATHSPECS: '1' },
  );
  const entries = result.stdout.split('\0').filter((entry) => entry !== '');
  return entries.includes(item.rel);
}

export function isTrackedAtRef(root, ref, relPath) {
  const rootAbs = assertRoot(root, 'isTrackedAtRef');
  const revision = assertRevision(ref, 'isTrackedAtRef');
  const item = normalizeRepoPath(rootAbs, relPath, 'isTrackedAtRef path');
  const result = runGit(
    rootAbs,
    ['ls-tree', '-r', '-z', '--name-only', revision, '--', item.rel],
    { GIT_LITERAL_PATHSPECS: '1' },
  );
  const entries = result.stdout.split('\0').filter((entry) => entry !== '');
  return entries.includes(item.rel);
}

export function getInfoExcludePath(root) {
  const rootAbs = assertRoot(root, 'getInfoExcludePath');
  let result;
  try {
    result = runGit(rootAbs, [
      'rev-parse',
      '--path-format=absolute',
      '--git-path',
      'info/exclude',
    ]);
  } catch (err) {
    throw wrapLocalExcludeError(
      `Failed to resolve git info/exclude path for "${rootAbs}"`,
      err,
      { root: rootAbs },
    );
  }
  const raw = stripTrailingNewline(result.stdout);
  if (raw.length === 0 || !path.isAbsolute(raw)) {
    throw localExcludeError(
      `git rev-parse returned an invalid info/exclude path for "${rootAbs}"`,
      { root: rootAbs, path: raw },
    );
  }
  return path.resolve(raw);
}

export function ensureLocalExclude(root, derivedRel) {
  const rootAbs = assertRoot(root, 'ensureLocalExclude');
  const rel = assertDerivedExcludePath(derivedRel, 'ensureLocalExclude');
  const excludePath = getInfoExcludePath(rootAbs);
  const existing = readExcludeFile(excludePath);
  const text = existing ?? '';
  const lines = parseLineRecords(text);
  const block = findManagedExcludeBlock(lines);
  const entry = formatExcludeEntry(rel);
  if (block) {
    const entries = blockEntries(lines, block);
    const merged = [...new Set([...entries, entry])].sort();
    const nextLines = [
      ...lines.slice(0, block.start),
      ...buildManagedBlockLines(merged),
      ...lines.slice(block.end + 1),
    ];
    const nextText = renderLineRecords(nextLines);
    if (nextText !== text) {
      writeExcludeFileAtomic(excludePath, nextText);
    }
    return;
  }
  const blockLines = buildManagedBlockLines([entry]);
  const separator = text.length > 0 && !text.endsWith('\n') ? '\n' : '';
  const nextText = `${text}${separator}${renderLineRecords(blockLines)}`;
  writeExcludeFileAtomic(excludePath, nextText);
}

export function removeLocalExclude(root, derivedRel) {
  const rootAbs = assertRoot(root, 'removeLocalExclude');
  const rel = assertDerivedExcludePath(derivedRel, 'removeLocalExclude');
  const excludePath = getInfoExcludePath(rootAbs);
  const existing = readExcludeFile(excludePath);
  if (existing === null) return;
  const lines = parseLineRecords(existing);
  const block = findManagedExcludeBlock(lines);
  if (!block) return;
  const entry = formatExcludeEntry(rel);
  const entries = blockEntries(lines, block);
  if (!entries.includes(entry)) return;
  const remaining = [...new Set(entries.filter((item) => item !== entry))].sort();
  const nextLines =
    remaining.length === 0
      ? [...lines.slice(0, block.start), ...lines.slice(block.end + 1)]
      : [
          ...lines.slice(0, block.start),
          ...buildManagedBlockLines(remaining),
          ...lines.slice(block.end + 1),
        ];
  const nextText = renderLineRecords(nextLines);
  if (nextText !== existing) {
    writeExcludeFileAtomic(excludePath, nextText);
  }
}

export function createWorktree(mainRoot, sliceId) {
  const rootAbs = assertRoot(mainRoot, 'createWorktree');
  const id = assertSliceId(sliceId);
  const worktreePath = path.join(rootAbs, '.worktrees', id);
  const branch = `feat/${id}`;

  if (fs.existsSync(worktreePath)) {
    throw new SliceError(`Worktree path "${worktreePath}" already exists`, {
      code: 'WORKTREE_EXISTS',
      details: { worktreePath, branch },
    });
  }
  if (branchExists(rootAbs, branch)) {
    throw new SliceError(`Branch "${branch}" already exists`, {
      code: 'BRANCH_EXISTS',
      details: { worktreePath, branch },
    });
  }
  const registered = listWorktreePaths(rootAbs).some((entry) =>
    samePath(entry, worktreePath),
  );
  if (registered) {
    throw new SliceError(`Worktree path "${worktreePath}" is already registered`, {
      code: 'WORKTREE_EXISTS',
      details: { worktreePath, branch },
    });
  }

  try {
    fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
  } catch (err) {
    throw new SliceError(
      `Failed to create worktree parent directory for "${worktreePath}": ${err.message}`,
      {
        code: 'WORKTREE_CREATE_FAILED',
        details: { worktreePath, branch },
      },
    );
  }
  runGit(rootAbs, ['worktree', 'add', '-b', branch, worktreePath, 'HEAD']);
  return { worktreePath, branch };
}

const inspectEmptyWorktreeDirectory = (worktreePath) => {
  try {
    if (!fs.lstatSync(worktreePath).isDirectory()) return false;
    return fs.readdirSync(worktreePath).length === 0;
  } catch {
    return false;
  }
};

const makeWorktreeRemoveError = ({ sliceId, worktreePath, branch, detail, causeCode }) => {
  const detailText = String(detail ?? '').trim();
  const causeCodeText = typeof causeCode === 'string' ? causeCode.trim() : '';
  const message =
    `Failed to remove worktree "${worktreePath}" for slice "${sliceId}" ` +
    `(branch "${branch}"): ${detailText}. Stop processes that may still use the worktree ` +
    `as their working directory (for example MCP servers, terminals, language servers, ` +
    `or watchers), then run "slice recover --slice ${sliceId}". State remains recoverable.`;
  return new SliceError(message, {
    code: 'WORKTREE_REMOVE_FAILED',
    details: {
      sliceId,
      worktreePath,
      branch,
      error: detailText,
      ...(causeCodeText ? { causeCode: causeCodeText } : {}),
    },
  });
};

export function removeWorktree(mainRoot, sliceId, options = {}) {
  const rootAbs = assertRoot(mainRoot, 'removeWorktree');
  const id = assertSliceId(sliceId);
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new SliceError('removeWorktree options must be an object', {
      code: 'GIT_INVALID_ARGS',
    });
  }
  const force = options.force === true;
  const worktreePath = path.join(rootAbs, '.worktrees', id);
  const branch = `feat/${id}`;

  const registered = listWorktreePaths(rootAbs).some((entry) =>
    samePath(entry, worktreePath),
  );
  const pathExists = fs.existsSync(worktreePath);
  let removedWorktree = false;
  let deferredDirectory = null;

  const removePath = () => {
    fs.rmSync(worktreePath, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
  };

  if (registered && pathExists) {
    if (!force) {
      runGit(rootAbs, ['worktree', 'remove', worktreePath]);
      removedWorktree = true;
    } else {
      try {
        runGit(rootAbs, ['worktree', 'remove', '--force', worktreePath]);
        removedWorktree = true;
      } catch (gitErr) {
        const stillRegistered = listWorktreePaths(rootAbs).some((entry) =>
          samePath(entry, worktreePath),
        );
        if (stillRegistered) {
          throw makeWorktreeRemoveError({
            sliceId: id,
            worktreePath,
            branch,
            detail: gitErr instanceof Error ? gitErr.message : String(gitErr),
            causeCode: 'GIT_COMMAND_FAILED',
          });
        }
        if (fs.existsSync(worktreePath)) {
          try {
            removePath();
          } catch (rmErr) {
            if (inspectEmptyWorktreeDirectory(worktreePath)) {
              deferredDirectory = worktreePath;
            } else {
              throw makeWorktreeRemoveError({
                sliceId: id,
                worktreePath,
                branch,
                detail: rmErr instanceof Error ? rmErr.message : String(rmErr),
                causeCode: rmErr?.code,
              });
            }
          }
        }
        runGit(rootAbs, ['worktree', 'prune']);
        removedWorktree = true;
      }
    }
  } else if (registered) {
    runGit(rootAbs, ['worktree', 'prune']);
  } else if (pathExists) {
    if (!force) {
      throw new SliceError(
        `Worktree path "${worktreePath}" exists but is not a registered git worktree; use force to remove it`,
        { code: 'WORKTREE_NOT_REGISTERED', details: { worktreePath, branch } },
      );
    }
    try {
      removePath();
    } catch (rmErr) {
      if (inspectEmptyWorktreeDirectory(worktreePath)) {
        deferredDirectory = worktreePath;
      } else {
        throw makeWorktreeRemoveError({
          sliceId: id,
          worktreePath,
          branch,
          detail: rmErr instanceof Error ? rmErr.message : String(rmErr),
          causeCode: rmErr?.code,
        });
      }
    }
    runGit(rootAbs, ['worktree', 'prune']);
    removedWorktree = true;
  }

  let removedBranch = false;
  if (branchExists(rootAbs, branch)) {
    runGit(rootAbs, ['branch', '-D', branch]);
    removedBranch = true;
  }
  if (deferredDirectory !== null) {
    return { removedWorktree: true, removedBranch, deferredDirectory };
  }
  return { removedWorktree, removedBranch };
}

export function transferDocs({ mainRoot, worktreePath, paths, backupDir } = {}) {
  const mainRootAbs = assertRoot(mainRoot, 'transferDocs mainRoot');
  const worktreeAbs = assertRoot(worktreePath, 'transferDocs worktreePath');
  const backupAbs = assertBackupDir(backupDir, 'transferDocs');
  const mainReal = getRealRoot(mainRootAbs, 'main repository root');

  let worktreeStat;
  try {
    worktreeStat = fs.statSync(worktreeAbs);
  } catch (err) {
    throw new SliceError(
      `Worktree "${worktreeAbs}" is missing or inaccessible: ${err.message}`,
      { code: 'WORKTREE_MISSING', details: { worktreePath: worktreeAbs } },
    );
  }
  if (!worktreeStat.isDirectory()) {
    throw new SliceError(`Worktree "${worktreeAbs}" is not a directory`, {
      code: 'WORKTREE_MISSING',
      details: { worktreePath: worktreeAbs },
    });
  }
  const worktreeReal = getRealRoot(worktreeAbs, 'worktree root');

  const items = normalizeRepoPathList(paths, mainRootAbs, 'transferDocs paths');
  const prepared = [];
  for (const item of items) {
    if (isTrackedAtHead(mainRootAbs, item.rel)) {
      throw new SliceError(`Docs path "${item.rel}" is tracked at HEAD`, {
        code: 'DOC_TRACKED_AT_HEAD',
        details: { path: item.rel },
      });
    }
    const source = resolveExistingRegularFile(mainRootAbs, mainReal, item, 'Docs file');
    const worktreeItem = normalizeRepoPath(
      worktreeAbs,
      item.rel,
      'transferDocs worktree path',
    );
    assertSafeWriteTarget(worktreeAbs, worktreeReal, worktreeItem, 'Docs destination');
    prepared.push({ rel: item.rel, source: source.realPath, worktreeItem });
  }

  for (const entry of prepared) {
    const backupFile = path.resolve(backupAbs, ...entry.rel.split('/'));
    try {
      fs.mkdirSync(path.dirname(backupFile), { recursive: true });
      fs.copyFileSync(entry.source, backupFile);
    } catch (err) {
      throw new SliceError(
        `Failed to back up docs file "${entry.rel}" to "${backupFile}": ${err.message}`,
        {
          code: 'DOCS_BACKUP_FAILED',
          details: { path: entry.rel, backupFile },
        },
      );
    }
  }

  for (const entry of prepared) {
    copyFileIntoRoot(
      worktreeAbs,
      worktreeReal,
      entry.worktreeItem,
      entry.source,
      'Docs destination',
    );
  }

  for (const entry of prepared) {
    const mainItem = normalizeRepoPath(mainRootAbs, entry.rel, 'Docs path');
    try {
      fs.unlinkSync(mainItem.abs);
    } catch (err) {
      throw new SliceError(
        `Failed to remove main docs file "${entry.rel}": ${err.message}`,
        { code: 'DOC_DELETE_FAILED', details: { path: entry.rel, abs: mainItem.abs } },
      );
    }
  }
}

export function restoreDocs({ mainRoot, backupDir, paths } = {}) {
  const mainRootAbs = assertRoot(mainRoot, 'restoreDocs mainRoot');
  assertNonEmptyString(
    backupDir,
    'restoreDocs requires a backup directory path',
    'GIT_INVALID_ARGS',
  );
  const backupAbs = path.resolve(backupDir);
  const mainReal = getRealRoot(mainRootAbs, 'main repository root');
  const items = normalizeRepoPathList(paths, mainRootAbs, 'restoreDocs paths');

  const prepared = [];
  for (const item of items) {
    if (isTrackedAtHead(mainRootAbs, item.rel)) {
      throw new SliceError(`Docs path "${item.rel}" is tracked at HEAD`, {
        code: 'DOC_TRACKED_AT_HEAD',
        details: { path: item.rel },
      });
    }
    assertSafeWriteTarget(mainRootAbs, mainReal, item, 'Restored docs destination');

    const backupFile = path.resolve(backupAbs, ...item.rel.split('/'));
    if (fs.existsSync(backupFile)) {
      let stat;
      try {
        stat = fs.statSync(backupFile);
      } catch (err) {
        throw new SliceError(
          `Failed to access docs backup "${item.rel}": ${err.message}`,
          { code: 'DOC_BACKUP_MISSING', details: { path: item.rel, backupFile } },
        );
      }
      if (!stat.isFile()) {
        throw new SliceError(`Docs backup "${item.rel}" is not a regular file`, {
          code: 'DOC_BACKUP_MISSING',
          details: { path: item.rel, backupFile },
        });
      }
      prepared.push({ item, source: backupFile });
      continue;
    }

    if (fs.existsSync(item.abs)) {
      let stat;
      try {
        stat = fs.statSync(item.abs);
      } catch (err) {
        throw new SliceError(
          `Failed to access docs path "${item.rel}": ${err.message}`,
          { code: 'GIT_FILE_ACCESS_FAILED', details: { path: item.rel } },
        );
      }
      if (!stat.isFile()) {
        throw new SliceError(`Docs path "${item.rel}" is not a regular file`, {
          code: 'GIT_NOT_REGULAR_FILE',
          details: { path: item.rel },
        });
      }
      prepared.push({ item, source: null });
      continue;
    }

    throw new SliceError(
      `Docs backup for "${item.rel}" is missing at "${backupFile}"`,
      {
        code: 'DOC_BACKUP_MISSING',
        details: { path: item.rel, backupDir: backupAbs },
      },
    );
  }

  for (const entry of prepared) {
    if (entry.source === null) continue;
    copyFileIntoRoot(
      mainRootAbs,
      mainReal,
      entry.item,
      entry.source,
      'Restored docs destination',
    );
  }
  deleteDocsBackup(backupAbs);
}

export function deleteDocsBackup(backupDir) {
  const backupAbs = assertBackupDir(backupDir, 'deleteDocsBackup');
  try {
    fs.rmSync(backupAbs, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
  } catch (err) {
    throw new SliceError(`Failed to delete docs backup "${backupAbs}": ${err.message}`, {
      code: 'DOCS_BACKUP_DELETE_FAILED',
      details: { path: backupAbs },
    });
  }
}

export function commitDocs(worktreePath, paths, sliceId) {
  const worktreeAbs = assertRoot(worktreePath, 'commitDocs');
  const id = assertSliceId(sliceId);
  const items = normalizeRepoPathList(paths, worktreeAbs, 'commitDocs paths');
  const worktreeReal = getRealRoot(worktreeAbs, 'worktree root');

  for (const item of items) {
    let stat;
    try {
      stat = fs.statSync(item.abs);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        throw new SliceError(`Docs file "${item.rel}" is missing at "${item.abs}"`, {
          code: 'GIT_FILE_MISSING',
          details: { path: item.rel, abs: item.abs },
        });
      }
      throw new SliceError(`Failed to access docs file "${item.rel}": ${err.message}`, {
        code: 'GIT_FILE_ACCESS_FAILED',
        details: { path: item.rel, abs: item.abs },
      });
    }
    if (!stat.isFile()) {
      throw new SliceError(`Docs file "${item.rel}" is not a regular file`, {
        code: 'GIT_NOT_REGULAR_FILE',
        details: { path: item.rel, abs: item.abs },
      });
    }
    let realPath;
    try {
      realPath = fs.realpathSync(item.abs);
    } catch (err) {
      throw new SliceError(`Failed to resolve docs file "${item.rel}": ${err.message}`, {
        code: 'GIT_PATH_RESOLVE_FAILED',
        details: { path: item.rel, abs: item.abs },
      });
    }
    if (!isPathInside(worktreeReal, realPath)) {
      throw new SliceError(`Docs file "${item.rel}" resolves outside the worktree`, {
        code: 'GIT_PATH_ESCAPE',
        details: { path: item.rel, abs: item.abs, realPath },
      });
    }
  }

  const rels = items.map((item) => item.rel);
  runGit(worktreeAbs, ['add', '--', ...rels]);
  runGit(worktreeAbs, [
    'commit',
    '-m',
    `docs(slice): add spec and plan for ${id}`,
    '--',
    ...rels,
  ]);
  return getHead(worktreeAbs);
}

export function copyWorktreeFiles(mainRoot, worktreePath, copyPaths) {
  const mainRootAbs = assertRoot(mainRoot, 'copyWorktreeFiles mainRoot');
  const worktreeAbs = assertRoot(worktreePath, 'copyWorktreeFiles worktreePath');
  const mainReal = getRealRoot(mainRootAbs, 'main repository root');

  let worktreeStat;
  try {
    worktreeStat = fs.statSync(worktreeAbs);
  } catch (err) {
    throw new SliceError(
      `Worktree "${worktreeAbs}" is missing or inaccessible: ${err.message}`,
      { code: 'WORKTREE_MISSING', details: { worktreePath: worktreeAbs } },
    );
  }
  if (!worktreeStat.isDirectory()) {
    throw new SliceError(`Worktree "${worktreeAbs}" is not a directory`, {
      code: 'WORKTREE_MISSING',
      details: { worktreePath: worktreeAbs },
    });
  }
  const worktreeReal = getRealRoot(worktreeAbs, 'worktree root');

  if (!Array.isArray(copyPaths)) {
    throw new SliceError('copyWorktreeFiles requires an array of repository-relative paths', {
      code: 'GIT_INVALID_ARGS',
    });
  }
  const items = normalizeRepoPathList(copyPaths, mainRootAbs, 'copyWorktreeFiles paths', {
    allowEmpty: true,
    dedupe: true,
  });

  const prepared = [];
  for (const item of items) {
    if (isTrackedAtHead(mainRootAbs, item.rel) || isTrackedAtHead(worktreeAbs, item.rel)) {
      throw new SliceError(`Copy path "${item.rel}" is tracked at HEAD`, {
        code: 'COPY_TRACKED_AT_HEAD',
        details: { path: item.rel },
      });
    }
    const source = resolveExistingRegularFile(mainRootAbs, mainReal, item, 'Copy source');
    if (!isIgnored(worktreeAbs, item.rel)) {
      throw new SliceError(`Copy path "${item.rel}" is not ignored by git in the worktree`, {
        code: 'COPY_NOT_IGNORED',
        details: { path: item.rel },
      });
    }
    const worktreeItem = normalizeRepoPath(
      worktreeAbs,
      item.rel,
      'copyWorktreeFiles destination',
    );
    assertSafeWriteTarget(worktreeAbs, worktreeReal, worktreeItem, 'Copy destination');
    prepared.push({ source: source.realPath, worktreeItem });
  }

  for (const entry of prepared) {
    copyFileIntoRoot(
      worktreeAbs,
      worktreeReal,
      entry.worktreeItem,
      entry.source,
      'Copy destination',
    );
  }
}

export function getBranchTip(root, branch) {
  const rootAbs = assertRoot(root, 'getBranchTip');
  assertNonEmptyString(branch, 'getBranchTip requires a branch name', 'GIT_INVALID_ARGS');
  const ref = branch.startsWith('refs/heads/') ? branch : `refs/heads/${branch}`;
  const result = runGit(rootAbs, ['rev-parse', '--verify', `${ref}^{commit}`]);
  return parseSha(result.stdout, `getBranchTip(${branch})`);
}

export function isAncestor(root, ancestor, descendant) {
  const rootAbs = assertRoot(root, 'isAncestor');
  const left = assertRevision(ancestor, 'isAncestor ancestor');
  const right = assertRevision(descendant, 'isAncestor descendant');
  const args = ['merge-base', '--is-ancestor', left, right];
  const result = spawnGit(rootAbs, args);
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  throw gitError(result, rootAbs, args);
}

export function detectCompletedMerge({
  mainRoot,
  integrationBranch,
  integrationBaseSha,
  sliceBranch,
} = {}) {
  const rootAbs = assertRoot(mainRoot, 'detectCompletedMerge mainRoot');
  assertNonEmptyString(
    integrationBranch,
    'detectCompletedMerge requires integrationBranch',
    'GIT_INVALID_ARGS',
  );
  const baseSha = assertRevision(integrationBaseSha, 'detectCompletedMerge');
  assertNonEmptyString(
    sliceBranch,
    'detectCompletedMerge requires sliceBranch',
    'GIT_INVALID_ARGS',
  );

  let currentBranch;
  try {
    currentBranch = getCurrentBranch(rootAbs);
  } catch (err) {
    if (err instanceof SliceError && err.code === 'GIT_DETACHED_HEAD') {
      return { state: 'diverged' };
    }
    throw err;
  }
  if (currentBranch !== integrationBranch) {
    return { state: 'diverged' };
  }

  const mainHead = getHead(rootAbs);
  const sliceTip = getBranchTip(rootAbs, sliceBranch);
  if (mainHead === baseSha) {
    return { state: 'none' };
  }
  if (mainHead === sliceTip && isAncestor(rootAbs, baseSha, mainHead)) {
    return { state: 'merged', tip: mainHead };
  }
  return { state: 'diverged' };
}

export function mergeFastForward({
  mainRoot,
  integrationBranch,
  sliceBranch,
  expectedBaseHead,
} = {}) {
  const rootAbs = assertRoot(mainRoot, 'mergeFastForward mainRoot');
  assertNonEmptyString(
    integrationBranch,
    'mergeFastForward requires integrationBranch',
    'GIT_INVALID_ARGS',
  );
  assertNonEmptyString(
    sliceBranch,
    'mergeFastForward requires sliceBranch',
    'GIT_INVALID_ARGS',
  );
  const expected = assertRevision(expectedBaseHead, 'mergeFastForward expectedBaseHead');

  let currentBranch;
  try {
    currentBranch = getCurrentBranch(rootAbs);
  } catch (err) {
    if (err instanceof SliceError && err.code === 'GIT_DETACHED_HEAD') {
      throw new SliceError('Cannot fast-forward merge from a detached HEAD', {
        code: 'MERGE_BRANCH_MISMATCH',
        details: { expectedBranch: integrationBranch },
      });
    }
    throw err;
  }
  if (currentBranch !== integrationBranch) {
    throw new SliceError(
      `Cannot fast-forward merge: current branch is "${currentBranch}", expected "${integrationBranch}"`,
      {
        code: 'MERGE_BRANCH_MISMATCH',
        details: { currentBranch, integrationBranch },
      },
    );
  }

  const mainHead = getHead(rootAbs);
  if (mainHead !== expected) {
    throw new SliceError(
      `Cannot fast-forward merge: integration branch HEAD ${mainHead} does not match expected base ${expected}`,
      {
        code: 'MERGE_BASE_MISMATCH',
        details: { mainHead, expectedBaseHead: expected },
      },
    );
  }

  const dirty = getDirty(rootAbs);
  if (dirty.length > 0) {
    const dirtyPaths = dirty.map((entry) => entry.path);
    throw new SliceError(
      `Cannot fast-forward merge: main working tree is not clean (${dirtyPaths.join(', ')})`,
      {
        code: 'MERGE_MAIN_DIRTY',
        details: { paths: dirtyPaths },
      },
    );
  }

  const sliceTip = getBranchTip(rootAbs, sliceBranch);
  if (!isAncestor(rootAbs, expected, sliceTip)) {
    throw new SliceError(
      `Cannot fast-forward merge: branch "${sliceBranch}" is not a descendant of expected base ${expected}`,
      {
        code: 'MERGE_DIVERGED',
        details: { expectedBaseHead: expected, sliceTip, sliceBranch },
      },
    );
  }

  runGit(rootAbs, ['merge', '--ff-only', sliceTip]);
  const merged = getHead(rootAbs);
  if (merged !== sliceTip) {
    throw new SliceError(
      `Fast-forward merge did not advance "${integrationBranch}" to "${sliceBranch}"`,
      {
        code: 'MERGE_FAILED',
        details: { expected: sliceTip, actual: merged },
      },
    );
  }
  return { sha: merged };
}
