#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SliceError } from './slice/errors.mjs';
import { loadConfig } from './slice/config.mjs';
import * as gitModule from './slice/git.mjs';
import * as stateModule from './slice/state.mjs';
import * as execModule from './slice/exec.mjs';
import * as lifecycleModule from './slice/lifecycle.mjs';
import * as portproxyModule from './slice/portproxy.mjs';
import { resolveRepositoryRoot } from './root.mjs';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

const USAGE = `Usage:
  node scripts/slice.mjs plan accept --spec <path> --plan <path> [--slice <id>]
  node scripts/slice.mjs slice start --spec <path> --plan <path> [--slice <id>]
  node scripts/slice.mjs slice status [--slice <id>] [--json]
  node scripts/slice.mjs slice resume --slice <id>
  node scripts/slice.mjs slice exec [--slice <id>] -- <command...>
  node scripts/slice.mjs slice close --slice <id>
  node scripts/slice.mjs slice abort --slice <id>
  node scripts/slice.mjs slice discard --slice <id> [--force]
  node scripts/slice.mjs slice recover --slice <id>
  node scripts/slice.mjs slice teardown --slice <id> [--volumes]
  node scripts/slice.mjs config validate
  node scripts/slice.mjs portproxy install|uninstall|status`;

class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

const pickFunction = (options, name, namespace) => {
  const nestedDeps = isPlainObject(options?.deps) ? options.deps : null;
  for (const source of [options, nestedDeps]) {
    if (!source) continue;
    if (typeof source[name] === 'function') return source[name];
    if (namespace) {
      const nested = source[namespace];
      if (isPlainObject(nested) && typeof nested[name] === 'function') return nested[name];
      const modules = source.modules;
      if (
        isPlainObject(modules) &&
        isPlainObject(modules[namespace]) &&
        typeof modules[namespace][name] === 'function'
      ) {
        return modules[namespace][name];
      }
    }
  }
  return null;
};

const makeWriter = (value, fallback) => {
  if (typeof value === 'function') return value;
  if (value && typeof value.write === 'function') return (text) => value.write(text);
  return fallback;
};

const parseOptions = (tokens, optionSpec, context) => {
  const values = {};
  const positional = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token.startsWith('--') || token === '--') {
      positional.push(token);
      continue;
    }
    const equalsIndex = token.indexOf('=');
    const name = equalsIndex === -1 ? token : token.slice(0, equalsIndex);
    const inlineValue = equalsIndex === -1 ? undefined : token.slice(equalsIndex + 1);
    const spec = hasOwn(optionSpec, name) ? optionSpec[name] : null;
    if (!spec) {
      throw new UsageError(`Unknown option "${name}" for ${context}.`);
    }
    if (hasOwn(values, spec.key)) {
      throw new UsageError(`Option "${name}" was specified more than once for ${context}.`);
    }
    if (spec.type === 'boolean') {
      if (inlineValue !== undefined) {
        throw new UsageError(`Option "${name}" does not take a value for ${context}.`);
      }
      values[spec.key] = true;
      continue;
    }
    let value;
    if (inlineValue !== undefined) {
      if (inlineValue.length === 0) {
        throw new UsageError(`Option "${name}" requires a value for ${context}.`);
      }
      value = inlineValue;
    } else {
      const next = tokens[index + 1];
      if (next === undefined || next === '--' || next.startsWith('--')) {
        throw new UsageError(`Option "${name}" requires a value for ${context}.`);
      }
      value = next;
      index += 1;
    }
    values[spec.key] = value;
  }
  for (const [name, spec] of Object.entries(optionSpec)) {
    if (spec.required === true && !hasOwn(values, spec.key)) {
      throw new UsageError(`Missing required option "${name}" for ${context}.`);
    }
  }
  if (positional.length > 0) {
    throw new UsageError(`Unexpected argument "${positional[0]}" for ${context}.`);
  }
  return values;
};

const parseExecOptions = (tokens) => {
  const values = {};
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === '--') {
      const command = tokens.slice(index + 1);
      if (command.length === 0) {
        throw new UsageError('slice exec requires a command after "--".');
      }
      return { values, command };
    }
    if (!token.startsWith('--')) {
      throw new UsageError(
        `Unexpected argument "${token}" for slice exec; place the command after "--".`,
      );
    }
    const equalsIndex = token.indexOf('=');
    const name = equalsIndex === -1 ? token : token.slice(0, equalsIndex);
    const inlineValue = equalsIndex === -1 ? undefined : token.slice(equalsIndex + 1);
    if (name !== '--slice') {
      throw new UsageError(`Unknown option "${name}" for slice exec.`);
    }
    if (hasOwn(values, 'sliceId')) {
      throw new UsageError('Option "--slice" was specified more than once for slice exec.');
    }
    if (inlineValue !== undefined) {
      if (inlineValue.length === 0) {
        throw new UsageError('Option "--slice" requires a value for slice exec.');
      }
      values.sliceId = inlineValue;
      continue;
    }
    const next = tokens[index + 1];
    if (next === undefined || next === '--' || next.startsWith('--')) {
      throw new UsageError('Option "--slice" requires a value for slice exec.');
    }
    values.sliceId = next;
    index += 1;
  }
  throw new UsageError('slice exec requires "--" followed by a command.');
};

const resolveRepo = async (context) => {
  const { options, cwd } = context;
  const resolveMainRootFn = pickFunction(options, 'resolveMainRoot', 'git') ?? gitModule.resolveMainRoot;
  const getGitCommonDirFn =
    pickFunction(options, 'getGitCommonDir', 'git') ?? gitModule.getGitCommonDir;
  const mainRaw = await Promise.resolve(resolveMainRootFn(cwd));
  if (typeof mainRaw !== 'string' || mainRaw.trim().length === 0) {
    throw new SliceError('Git returned an invalid main worktree path', {
      code: 'GIT_INVALID_OUTPUT',
    });
  }
  const mainRoot = path.resolve(mainRaw);
  const commonRaw = await Promise.resolve(getGitCommonDirFn(mainRoot));
  if (typeof commonRaw !== 'string' || commonRaw.trim().length === 0) {
    throw new SliceError('Git returned an invalid git common directory', {
      code: 'GIT_INVALID_OUTPUT',
    });
  }
  const commonDir = path.resolve(mainRoot, commonRaw);
  return { mainRoot, commonDir };
};

const resolveStateHome = (context) => {
  const { options, env } = context;
  const nestedDeps = isPlainObject(options.deps) ? options.deps : {};
  const explicit = options.stateHome ?? nestedDeps.stateHome;
  if (explicit !== undefined && explicit !== null) {
    if (typeof explicit !== 'string' || explicit.trim().length === 0 || explicit.includes('\0')) {
      throw new SliceError('stateHome must be a non-empty path', {
        code: 'CLI_INVALID_ARGS',
      });
    }
    return explicit;
  }
  const defaultFn =
    pickFunction(options, 'defaultStateHome', 'state') ?? stateModule.defaultStateHome;
  const computed = defaultFn(env);
  if (typeof computed !== 'string' || computed.trim().length === 0) {
    throw new SliceError('Failed to resolve the SOWA state home directory', {
      code: 'CLI_STATE_HOME_INVALID',
    });
  }
  return computed;
};

const getHelperStatus = async (context, stateHome, options = {}) => {
  const installedFn =
    pickFunction(context.options, 'isHelperInstalled', 'portproxy') ??
    portproxyModule.isHelperInstalled;
  let raw;
  try {
    raw = await Promise.resolve(
      installedFn({
        stateHome,
        env: context.env,
        ...(options.portproxyDeps !== undefined ? { deps: options.portproxyDeps } : {}),
      }),
    );
  } catch (err) {
    return {
      installed: false,
      versionMatches: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
  const result = {
    installed: isPlainObject(raw) && raw.installed === true,
    versionMatches: isPlainObject(raw) && raw.versionMatches === true,
  };
  if (isPlainObject(raw) && typeof raw.reason === 'string' && raw.reason.length > 0) {
    result.reason = raw.reason;
  }
  return result;
};

const getHelperHint = (context) => {
  const hintFn =
    pickFunction(context.options, 'helperInstallHint', 'portproxy') ??
    portproxyModule.helperInstallHint;
  try {
    const value = hintFn();
    return typeof value === 'string' ? value : '';
  } catch {
    return '';
  }
};

const enrichStatusRow = (rawRow, { mainRoot, commonDir, options, helper }) => {
  const base = isPlainObject(rawRow) ? { ...rawRow } : {};
  const sliceId = typeof base.sliceId === 'string' && base.sliceId.length > 0 ? base.sliceId : null;
  let integrationBranch =
    typeof base.integrationBranch === 'string' && base.integrationBranch.length > 0
      ? base.integrationBranch
      : null;
  if (!integrationBranch && sliceId !== null && mainRoot && commonDir) {
    try {
      const resolvePathsFn =
        pickFunction(options, 'resolveStatePaths', 'state') ?? stateModule.resolveStatePaths;
      const readSliceFn = pickFunction(options, 'readSlice', 'state') ?? stateModule.readSlice;
      const paths = resolvePathsFn(mainRoot, { commonDir });
      const record = readSliceFn(paths, sliceId, null);
      if (
        isPlainObject(record) &&
        typeof record.integrationBranch === 'string' &&
        record.integrationBranch.length > 0
      ) {
        integrationBranch = record.integrationBranch;
      }
    } catch {
      integrationBranch = null;
    }
  }
  const row = {
    sliceId,
    phase: base.phase ?? null,
    pendingMove: base.pendingMove ?? null,
    worktreePath: base.worktreePath ?? null,
    branch: base.branch ?? null,
    ...(integrationBranch ? { integrationBranch } : {}),
    integrationBaseSha: base.integrationBaseSha ?? null,
    sliceBaseSha: base.sliceBaseSha ?? null,
    sandbox: base.sandbox ?? null,
  };
  for (const [key, value] of Object.entries(base)) {
    if (key === 'integrationBranch') continue;
    if (!hasOwn(row, key)) row[key] = value;
  }
  row.helper = helper;
  return row;
};

const formatPendingMove = (pendingMove) => {
  if (!isPlainObject(pendingMove)) return 'none';
  const parts = [];
  if (typeof pendingMove.reason === 'string' && pendingMove.reason.length > 0) {
    parts.push(pendingMove.reason);
  }
  if (typeof pendingMove.targetDirectory === 'string' && pendingMove.targetDirectory.length > 0) {
    parts.push(`-> ${pendingMove.targetDirectory}`);
  }
  if (typeof pendingMove.sessionId === 'string' && pendingMove.sessionId.length > 0) {
    parts.push(`(session ${pendingMove.sessionId})`);
  }
  return parts.length > 0 ? parts.join(' ') : 'present';
};

const formatSandbox = (sandbox) => {
  if (!isPlainObject(sandbox)) return 'none';
  const parts = [];
  if (typeof sandbox.ip === 'string' && sandbox.ip.length > 0) parts.push(sandbox.ip);
  if (isPlainObject(sandbox.portMap)) {
    const pairs = Object.entries(sandbox.portMap)
      .sort(([left], [right]) => Number(left) - Number(right) || String(left).localeCompare(String(right)))
      .map(([logical, host]) => `${logical}->${host}`);
    if (pairs.length > 0) parts.push(`ports ${pairs.join(', ')}`);
  }
  if (typeof sandbox.stackStatus === 'string' && sandbox.stackStatus.length > 0) {
    parts.push(`stack ${sandbox.stackStatus}`);
  }
  return parts.length > 0 ? parts.join('; ') : 'present';
};

const formatHelperLine = (helper, hint) => {
  if (helper.installed && helper.versionMatches) {
    return `Helper: installed (version matches)${
      typeof helper.reason === 'string' && helper.reason.length > 0 ? ` - ${helper.reason}` : ''
    }`;
  }
  const status = helper.installed ? 'installed (version mismatch)' : 'not installed';
  const reason = typeof helper.reason === 'string' ? helper.reason.trim() : '';
  const hintText = typeof hint === 'string' ? hint.trim() : '';
  let detail = reason;
  if (hintText.length > 0 && !reason.includes(hintText)) {
    detail = reason.length > 0 ? `${reason}; ${hintText}` : hintText;
  }
  return `Helper: ${status}${detail.length > 0 ? ` - ${detail}` : ''}`;
};

const formatStatusHuman = (rows, helper, hint) => {
  const lines = [];
  if (rows.length === 0) lines.push('No slices.');
  rows.forEach((row, index) => {
    if (index > 0) lines.push('');
    lines.push(`Slice: ${row.sliceId ?? '-'}`);
    lines.push(`  Phase: ${row.phase ?? '-'}`);
    lines.push(`  Pending move: ${formatPendingMove(row.pendingMove)}`);
    lines.push(`  Worktree: ${row.worktreePath ?? '-'}`);
    lines.push(`  Branch: ${row.branch ?? '-'}`);
    if (typeof row.integrationBranch === 'string' && row.integrationBranch.length > 0) {
      lines.push(`  Integration branch: ${row.integrationBranch}`);
    }
    lines.push(`  Integration base: ${row.integrationBaseSha ?? '-'}`);
    lines.push(`  Slice base: ${row.sliceBaseSha ?? '-'}`);
    lines.push(`  Sandbox: ${formatSandbox(row.sandbox)}`);
  });
  if (rows.length > 0) lines.push('');
  lines.push(formatHelperLine(helper, hint));
  return lines.join('\n');
};

const formatPortproxyStatus = (helper, hint) => {
  const lines = [
    `Portproxy helper: ${helper.installed ? 'installed' : 'not installed'}`,
    `Version matches: ${helper.versionMatches ? 'yes' : 'no'} (required ${
      portproxyModule.HELPER_VERSION
    })`,
  ];
  if (helper.installed && helper.versionMatches) return `${lines.join('\n')}\n`;
  const reason = typeof helper.reason === 'string' ? helper.reason.trim() : '';
  const hintText = typeof hint === 'string' ? hint.trim() : '';
  if (reason.length > 0) lines.push(`Reason: ${reason}`);
  if (hintText.length > 0 && !reason.includes(hintText)) lines.push(`Hint: ${hintText}`);
  return `${lines.join('\n')}\n`;
};

const DELETED_LABELS = {
  close: 'closed',
  abort: 'aborted',
  discard: 'discarded',
  recover: 'recovered',
  teardown: 'torn down',
  resume: 'updated',
};

const writeStartOutput = (writeOut, requestedSliceId, record, mainRoot) => {
  const sliceId =
    isPlainObject(record) && typeof record.sliceId === 'string' && record.sliceId.length > 0
      ? record.sliceId
      : typeof requestedSliceId === 'string' && requestedSliceId.length > 0
        ? requestedSliceId
        : null;
  const phase =
    isPlainObject(record) && typeof record.phase === 'string' && record.phase.length > 0
      ? record.phase
      : 'active';
  const worktreePath =
    isPlainObject(record) &&
    typeof record.worktreePath === 'string' &&
    record.worktreePath.length > 0
      ? record.worktreePath
      : sliceId !== null
        ? path.join(mainRoot, '.worktrees', sliceId)
        : null;
  const branch =
    isPlainObject(record) && typeof record.branch === 'string' && record.branch.length > 0
      ? record.branch
      : sliceId !== null
        ? `feat/${sliceId}`
        : null;
  const lines = [`Slice ${sliceId ?? '(unknown)'} started`, `Phase: ${phase}`];
  if (worktreePath !== null) lines.push(`Worktree: ${worktreePath}`);
  if (branch !== null) lines.push(`Branch: ${branch}`);
  writeOut(`${lines.join('\n')}\n`);
};

const writeSliceResult = (writeOut, action, sliceId, result) => {
  if (isPlainObject(result) && result.deleted === true) {
    const label = DELETED_LABELS[action] ?? 'removed';
    writeOut(`Slice ${sliceId}: ${label}; record removed\n`);
    return;
  }
  if (!isPlainObject(result)) {
    writeOut(`Slice ${sliceId}: ${action} completed\n`);
    return;
  }
  const id =
    typeof result.sliceId === 'string' && result.sliceId.length > 0 ? result.sliceId : sliceId;
  const phase =
    typeof result.phase === 'string' && result.phase.length > 0 ? result.phase : 'unknown';
  let line = `Slice ${id}: phase ${phase}`;
  if (isPlainObject(result.pendingMove)) {
    line += ` (pending ${result.pendingMove.reason ?? 'move'} to ${
      result.pendingMove.targetDirectory ?? 'unknown'
    })`;
  }
  writeOut(`${line}\n`);
};

const writeResultWarnings = (writeErr, result) => {
  if (!isPlainObject(result) || !Array.isArray(result.warnings)) return;
  for (const warning of result.warnings) {
    writeErr(`Warning: ${String(warning)}\n`);
  }
};

const escapePowerShellSingleQuoted = (value) => String(value).replace(/'/g, "''");

const buildElevatedRequest = (action, scriptPath) => {
  const elevatedArguments = `-NoProfile -ExecutionPolicy Bypass -File "${scriptPath}"`;
  const command = `$ErrorActionPreference = 'Stop'; $elevated = Start-Process -FilePath 'powershell.exe' -Verb RunAs -Wait -PassThru -ArgumentList '${escapePowerShellSingleQuoted(
    elevatedArguments,
  )}'; exit $elevated.ExitCode`;
  return {
    action,
    scriptPath,
    powershellPath: 'powershell.exe',
    powershellArgs: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
    elevatedArguments,
    file: 'powershell.exe',
    args: ['-NoProfile', '-NonInteractive', '-Command', command],
    command,
  };
};

const defaultSpawnElevated = (request) => {
  const result = spawnSync(request.file, request.args, {
    stdio: 'inherit',
    windowsHide: true,
  });
  if (result.error) {
    throw new SliceError(
      `Failed to launch elevated PowerShell for portproxy ${request.action}: ${result.error.message}`,
      {
        code: 'PORTROXY_ELEVATION_FAILED',
        details: { action: request.action, scriptPath: request.scriptPath },
      },
    );
  }
  if (typeof result.status !== 'number') {
    throw new SliceError(
      `Elevated portproxy ${request.action} did not return an exit code`,
      {
        code: 'PORTROXY_ELEVATION_FAILED',
        details: {
          action: request.action,
          scriptPath: request.scriptPath,
          signal: result.signal ?? null,
        },
      },
    );
  }
  return result.status;
};

const normalizeElevatedStatus = (result, action) => {
  if (result === undefined || result === null) return 0;
  if (typeof result === 'number') return result;
  if (isPlainObject(result)) {
    if (typeof result.status === 'number') return result.status;
    if (typeof result.exitCode === 'number') return result.exitCode;
  }
  throw new SliceError(`Invalid result from the elevated portproxy ${action} launcher`, {
    code: 'PORTROXY_ELEVATION_FAILED',
    details: { action },
  });
};

const runPortproxyScript = async (action, context) => {
  const scriptPath = path.resolve(MODULE_DIR, 'portproxy', `${action}.ps1`);
  const request = buildElevatedRequest(action, scriptPath);
  const spawnElevatedFn =
    pickFunction(context.options, 'spawnElevated', 'portproxy') ?? defaultSpawnElevated;
  const result = await Promise.resolve(spawnElevatedFn(request));
  const status = normalizeElevatedStatus(result, action);
  if (status !== 0) {
    throw new SliceError(`Elevated portproxy ${action} failed with exit code ${status}`, {
      code: 'PORTROXY_ELEVATION_FAILED',
      details: { action, scriptPath, status },
    });
  }
  context.writeOut(`Portproxy helper ${action === 'install' ? 'installed' : 'uninstalled'}.\n`);
};

const runSliceAction = async (action, rest, context) => {
  const { options, env, writeOut, writeErr } = context;

  if (action === 'start') {
    const values = parseOptions(
      rest,
      {
        '--spec': { type: 'value', key: 'specPath', required: true },
        '--plan': { type: 'value', key: 'planPath', required: true },
        '--slice': { type: 'value', key: 'sliceId' },
      },
      'slice start',
    );
    const { mainRoot } = await resolveRepo(context);
    const stateHome = resolveStateHome(context);
    const startSliceFn =
      pickFunction(options, 'startSlice', 'lifecycle') ?? lifecycleModule.startSlice;
    const record = await Promise.resolve(
      startSliceFn({
        mainRoot,
        inputRoot: path.resolve(context.cwd),
        specPath: values.specPath,
        planPath: values.planPath,
        sliceId: values.sliceId,
        env,
        stateHome,
      }),
    );
    writeStartOutput(writeOut, values.sliceId, record, mainRoot);
    writeResultWarnings(writeErr, record);
    return 0;
  }

  if (action === 'status') {
    const values = parseOptions(
      rest,
      {
        '--slice': { type: 'value', key: 'sliceId' },
        '--json': { type: 'boolean', key: 'json' },
      },
      'slice status',
    );
    const { mainRoot, commonDir } = await resolveRepo(context);
    const stateHome = resolveStateHome(context);
    const listStatusFn =
      pickFunction(options, 'listStatus', 'lifecycle') ?? lifecycleModule.listStatus;
    const listed = await Promise.resolve(
      listStatusFn({
        mainRoot,
        sliceId: values.sliceId,
        env,
        stateHome,
      }),
    );
    const rawRows = Array.isArray(listed)
      ? listed
      : isPlainObject(listed)
        ? [listed]
        : [];
    const helper = await getHelperStatus(context, stateHome, options);
    const rows = rawRows.map((row) =>
      enrichStatusRow(row, { mainRoot, commonDir, options, helper }),
    );
    if (values.sliceId !== undefined) {
      if (rows.length === 0) {
        throw new SliceError(`Slice "${values.sliceId}" does not exist`, {
          code: 'SLICE_NOT_FOUND',
          details: { sliceId: values.sliceId },
        });
      }
      if (values.json) {
        writeOut(`${JSON.stringify(rows[0], null, 2)}\n`);
        return 0;
      }
    } else if (values.json) {
      writeOut(`${JSON.stringify(rows, null, 2)}\n`);
      return 0;
    }
    const hint = getHelperHint(context);
    writeOut(`${formatStatusHuman(rows, helper, hint)}\n`);
    return 0;
  }

  if (action === 'exec') {
    const { values, command } = parseExecOptions(rest);
    const { mainRoot, commonDir } = await resolveRepo(context);
    const resolveExecSliceFn =
      pickFunction(options, 'resolveExecSlice', 'exec') ?? execModule.resolveExecSlice;
    const resolved = await Promise.resolve(
      resolveExecSliceFn({
        mainRoot,
        commonDir,
        sliceId: values.sliceId,
        cwd: context.cwd,
      }),
    );
    if (!isPlainObject(resolved) || !isPlainObject(resolved.slice)) {
      throw new SliceError('Failed to resolve slice for exec', {
        code: 'EXEC_SLICE_INVALID',
      });
    }
    const { slice, sandbox } = resolved;
    if (typeof slice.worktreePath !== 'string' || slice.worktreePath.trim().length === 0) {
      throw new SliceError(`Slice "${String(slice.sliceId)}" has no worktree path`, {
        code: 'EXEC_SLICE_INVALID',
        details: { sliceId: slice.sliceId ?? null },
      });
    }
    const sandboxConfig =
      isPlainObject(slice.config) && slice.config.sandbox !== undefined
        ? slice.config.sandbox
        : slice.config;
    const buildEnvFn = pickFunction(options, 'buildExecEnv', 'exec') ?? execModule.buildExecEnv;
    const execEnv = await Promise.resolve(
      buildEnvFn({
        sandboxConfig,
        sandboxRecord: sandbox ?? null,
        env,
      }),
    );
    const runExecCommandFn =
      pickFunction(options, 'runExecCommand', 'exec') ?? execModule.runExecCommand;
    const exitCode = await Promise.resolve(
      runExecCommandFn({
        command: command[0],
        args: command.slice(1),
        cwd: slice.worktreePath,
        env: execEnv,
      }),
    );
    if (typeof exitCode === 'number' && Number.isInteger(exitCode)) return exitCode;
    return 1;
  }

  const lifecycleActions = {
    resume: 'resumeSlice',
    close: 'closeSlice',
    abort: 'abortSlice',
    discard: 'discardSlice',
    recover: 'recoverSlice',
    teardown: 'teardownSlice',
  };
  if (!hasOwn(lifecycleActions, action)) {
    throw new UsageError(`Unknown slice action "${action}".`);
  }

  const spec = { '--slice': { type: 'value', key: 'sliceId', required: true } };
  if (action === 'discard') {
    spec['--force'] = { type: 'boolean', key: 'force' };
  }
  if (action === 'teardown') {
    spec['--volumes'] = { type: 'boolean', key: 'volumes' };
  }
  const values = parseOptions(rest, spec, `slice ${action}`);
  const { mainRoot } = await resolveRepo(context);
  const stateHome = resolveStateHome(context);
  const fnName = lifecycleActions[action];
  const lifecycleFn = pickFunction(options, fnName, 'lifecycle') ?? lifecycleModule[fnName];
  if (typeof lifecycleFn !== 'function') {
    throw new SliceError(`Lifecycle operation "${fnName}" is unavailable`, {
      code: 'CLI_OPERATION_UNAVAILABLE',
    });
  }
  const request = {
    mainRoot,
    sliceId: values.sliceId,
    env,
    stateHome,
  };
  if (action === 'discard') request.force = values.force === true;
  if (action === 'teardown') request.volumes = values.volumes === true;
  const result = await Promise.resolve(lifecycleFn(request));
  writeSliceResult(writeOut, action, values.sliceId, result);
  writeResultWarnings(writeErr, result);
  return 0;
};

const runPlanAction = async (action, rest, context) => {
  if (action !== 'accept') {
    throw new UsageError(`Unknown plan action "${action}".`);
  }
  const values = parseOptions(
    rest,
    {
      '--spec': { type: 'value', key: 'specPath', required: true },
      '--plan': { type: 'value', key: 'planPath', required: true },
      '--slice': { type: 'value', key: 'sliceId' },
    },
    'plan accept',
  );
  const { options, env, writeOut, writeErr } = context;
  const { mainRoot } = await resolveRepo(context);
  const stateHome = resolveStateHome(context);
  const acceptPlanFn =
    pickFunction(options, 'acceptPlan', 'lifecycle') ?? lifecycleModule.acceptPlan;
  const result = await Promise.resolve(
    acceptPlanFn({
      mainRoot,
      inputRoot: path.resolve(context.cwd),
      specPath: values.specPath,
      planPath: values.planPath,
      sliceId: values.sliceId,
      env,
      stateHome,
    }),
  );
  if (!isPlainObject(result)) {
    throw new SliceError('Plan acceptance returned no usable result', {
      code: 'PLAN_ACCEPT_INVALID_RESULT',
    });
  }
  if (result.mode === 'direct') {
    const lines = [
      `Plan accepted: slice ${result.sliceId}`,
      'Mode: direct (worktree isolation disabled)',
    ];
    if (typeof result.docsCommit === 'string' && result.docsCommit.length > 0) {
      lines.push(`Docs commit: ${result.docsCommit}`);
    }
    if (typeof result.specPath === 'string' && result.specPath.length > 0) {
      lines.push(`Spec: ${result.specPath}`);
    }
    if (typeof result.planPath === 'string' && result.planPath.length > 0) {
      lines.push(`Plan: ${result.planPath}`);
    }
    if (result.alreadyCommitted === true) lines.push('Docs already committed');
    writeOut(`${lines.join('\n')}\n`);
  } else {
    writeStartOutput(writeOut, values.sliceId, result, mainRoot);
    if (typeof result.sliceBaseSha === 'string' && result.sliceBaseSha.length > 0) {
      writeOut(`Docs commit: ${result.sliceBaseSha}\n`);
    }
  }
  writeResultWarnings(writeErr, result);
  return 0;
};

const runPortproxyAction = async (action, rest, context) => {
  if (action === 'install' || action === 'uninstall') {
    parseOptions(rest, {}, `portproxy ${action}`);
    await runPortproxyScript(action, context);
    return 0;
  }
  if (action === 'status') {
    parseOptions(rest, {}, 'portproxy status');
    const stateHome = resolveStateHome(context);
    const helper = await getHelperStatus(context, stateHome, context.options);
    const hint = getHelperHint(context);
    context.writeOut(formatPortproxyStatus(helper, hint));
    return 0;
  }
  throw new UsageError(`Unknown portproxy action "${action}".`);
};

const runConfigAction = async (action, rest, context) => {
  if (action === 'validate') {
    parseOptions(rest, {}, 'config validate');
    const root = resolveRepositoryRoot(context.cwd);
    const configPath = path.join(root, '.sowa', 'config.json');
    const config = loadConfig(root, { env: context.env });
    if (!config || config.filePresent !== true) {
      throw new SliceError(`No SOWA configuration file found at ${configPath}`, {
        code: 'CONFIG_NOT_FOUND',
      });
    }
    context.writeOut(`SOWA configuration is valid: ${configPath}\n`);
    return 0;
  }
  throw new UsageError(`Unknown config action "${action}".`);
};

const dispatch = async (argv, context) => {
  if (argv.length === 0) throw new UsageError('Missing command.');
  const group = argv[0];
  if (group === 'plan') {
    if (argv.length < 2) throw new UsageError('Missing plan action.');
    return await runPlanAction(argv[1], argv.slice(2), context);
  }
  if (group === 'slice') {
    if (argv.length < 2) throw new UsageError('Missing slice action.');
    return await runSliceAction(argv[1], argv.slice(2), context);
  }
  if (group === 'portproxy') {
    if (argv.length < 2) throw new UsageError('Missing portproxy action.');
    return await runPortproxyAction(argv[1], argv.slice(2), context);
  }
  if (group === 'config') {
    if (argv.length < 2) throw new UsageError('Missing config action.');
    return await runConfigAction(argv[1], argv.slice(2), context);
  }
  throw new UsageError(`Unknown command "${group}".`);
};

export async function runCli(argv = process.argv.slice(2), options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const nestedDeps = isPlainObject(opts.deps) ? opts.deps : {};
  const cwd = opts.cwd ?? nestedDeps.cwd ?? process.cwd();
  const env = opts.env ?? nestedDeps.env ?? process.env;
  const writeOut = makeWriter(opts.stdout ?? nestedDeps.stdout, (text) =>
    process.stdout.write(text),
  );
  const writeErr = makeWriter(opts.stderr ?? nestedDeps.stderr, (text) =>
    process.stderr.write(text),
  );

  try {
    if (!Array.isArray(argv)) {
      throw new UsageError('Arguments must be an array.');
    }
    if (argv.some((arg) => typeof arg !== 'string')) {
      throw new UsageError('Arguments must be strings.');
    }
    return await dispatch(argv, { options: opts, cwd, env, writeOut, writeErr });
  } catch (err) {
    if (err instanceof UsageError) {
      writeErr(`${err.message}\n\n${USAGE}\n`);
      return 2;
    }
    const message = err instanceof Error ? err.message : String(err);
    writeErr(`${message}\n`);
    return 1;
  }
}

export async function main(argv = process.argv.slice(2)) {
  const exitCode = await runCli(argv);
  process.exitCode = exitCode;
  return exitCode;
}

const resolveRealPath = (value) => {
  try {
    return fs.realpathSync(value);
  } catch {
    return path.resolve(value);
  }
};

const isEntryPoint = () => {
  if (typeof process.argv[1] !== 'string' || process.argv[1].length === 0) return false;
  const moduleUrl = pathToFileURL(resolveRealPath(fileURLToPath(import.meta.url))).href;
  const entryUrl = pathToFileURL(resolveRealPath(process.argv[1])).href;
  return process.platform === 'win32'
    ? moduleUrl.toLowerCase() === entryUrl.toLowerCase()
    : moduleUrl === entryUrl;
};

if (isEntryPoint()) {
  main().catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  });
}
