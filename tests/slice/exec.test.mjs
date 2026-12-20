import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SliceError } from '../../scripts/slice/errors.mjs';
import {
  buildExecEnv,
  resolveCommandForPlatform,
  resolveExecSlice,
  runExecCommand,
} from '../../scripts/slice/exec.mjs';
import {
  resolveStatePaths,
  writeSandbox,
  writeSlice,
} from '../../scripts/slice/state.mjs';

const makeTempDir = (t, prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const makeRepo = (t) => {
  const mainRoot = makeTempDir(t, 'sowa-exec-repo-');
  const commonDir = path.join(mainRoot, '.git');
  const paths = resolveStatePaths(mainRoot, { commonDir });
  return { mainRoot, commonDir, paths };
};

const makeSliceRecord = (mainRoot, sliceId, overrides = {}) => ({
  schemaVersion: 1,
  sliceId,
  worktreePath: path.join(mainRoot, '.worktrees', sliceId),
  branch: `feat/${sliceId}`,
  phase: 'active',
  sandboxEnabled: true,
  config: {
    worktree: { enabled: true, copy: [] },
    sandbox: {
      enabled: true,
      runtime: 'wsl-podman',
      wslDistro: null,
      composeFile: 'docker-compose.yml',
      healthService: null,
      healthTimeout: 60,
      env: {},
      teardown: { onVerifiedClosed: 'volumes', onFailed: 'containers' },
    },
  },
  ...overrides,
});

const makeSandboxRecord = (sliceId, overrides = {}) => ({
  schemaVersion: 1,
  sliceId,
  branch: `feat/${sliceId}`,
  projectName: `sowa-${sliceId}-abcd1234`,
  ip: '127.0.0.7',
  portMap: { 5432: 15432 },
  composeFile: 'docker-compose.yml',
  stackStatus: 'running',
  startedAt: '2026-12-20T10:00:00.000Z',
  ...overrides,
});

const assertSliceError = (fn, pattern, code) => {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof SliceError, `expected SliceError, got ${err?.name}`);
    assert.equal(err.name, 'SliceError');
    assert.equal(typeof err.code, 'string');
    if (code) assert.equal(err.code, code);
    if (pattern) assert.match(err.message, pattern);
    return true;
  });
};

test('resolveExecSlice resolves an explicit slice id and its sandbox record', (t) => {
  const { mainRoot, commonDir, paths } = makeRepo(t);
  const alpha = makeSliceRecord(mainRoot, 'alpha');
  const beta = makeSliceRecord(mainRoot, 'beta');
  writeSlice(paths, 'alpha', alpha);
  writeSlice(paths, 'beta', beta);
  writeSandbox(paths, 'alpha', makeSandboxRecord('alpha'));

  const resolved = resolveExecSlice({
    mainRoot,
    commonDir,
    sliceId: 'alpha',
    cwd: mainRoot,
  });

  assert.deepEqual(resolved.slice, alpha);
  assert.equal(resolved.sandbox.sliceId, 'alpha');
  assert.equal(resolved.sandbox.ip, '127.0.0.7');

  const canonical = resolveExecSlice({
    mainRoot,
    commonDir,
    sliceId: 'Alpha',
    cwd: mainRoot,
  });
  assert.equal(canonical.slice.sliceId, 'alpha');
  assert.deepEqual(canonical.slice, alpha);

  assertSliceError(
    () => resolveExecSlice({ mainRoot, commonDir, sliceId: 'missing' }),
    /missing/,
  );
});

test('resolveExecSlice returns null sandbox when no sandbox record exists', (t) => {
  const { mainRoot, commonDir, paths } = makeRepo(t);
  writeSlice(paths, 'alpha', makeSliceRecord(mainRoot, 'alpha'));

  const resolved = resolveExecSlice({ mainRoot, commonDir, sliceId: 'alpha' });

  assert.equal(resolved.slice.sliceId, 'alpha');
  assert.equal(resolved.sandbox, null);
});

test('resolveExecSlice resolves cwd inside exactly one recorded worktree', (t) => {
  const { mainRoot, commonDir, paths } = makeRepo(t);
  const alphaWorktree = path.join(mainRoot, '.worktrees', 'alpha');
  const alphaSubdir = path.join(alphaWorktree, 'src', 'nested');
  fs.mkdirSync(alphaSubdir, { recursive: true });
  writeSlice(paths, 'alpha', makeSliceRecord(mainRoot, 'alpha'));
  writeSlice(paths, 'beta', makeSliceRecord(mainRoot, 'beta'));
  writeSandbox(paths, 'alpha', makeSandboxRecord('alpha'));

  const atRoot = resolveExecSlice({ mainRoot, commonDir, cwd: alphaWorktree });
  assert.equal(atRoot.slice.sliceId, 'alpha');
  assert.equal(atRoot.sandbox.sliceId, 'alpha');

  const inSubdir = resolveExecSlice({ mainRoot, commonDir, cwd: alphaSubdir });
  assert.equal(inSubdir.slice.sliceId, 'alpha');
});

test('resolveExecSlice rejects cwd in main, outside worktrees, or boundary siblings', (t) => {
  const { mainRoot, commonDir, paths } = makeRepo(t);
  writeSlice(paths, 'alpha', makeSliceRecord(mainRoot, 'alpha'));
  writeSlice(paths, 'beta', makeSliceRecord(mainRoot, 'beta'));
  const sibling = path.join(mainRoot, '.worktrees', 'alpha-extra', 'sub');
  fs.mkdirSync(sibling, { recursive: true });

  assertSliceError(
    () => resolveExecSlice({ mainRoot, commonDir, cwd: mainRoot }),
    /--slice/,
  );
  assertSliceError(
    () => resolveExecSlice({ mainRoot, commonDir, cwd: sibling }),
    /--slice/,
  );
  assertSliceError(
    () => resolveExecSlice({ mainRoot, commonDir, cwd: os.tmpdir() }),
    /--slice/,
  );
});

test('resolveExecSlice rejects ambiguous cwd matching multiple worktrees', (t) => {
  const { mainRoot, commonDir, paths } = makeRepo(t);
  const outer = path.join(mainRoot, '.worktrees', 'outer');
  const inner = path.join(outer, 'inner');
  fs.mkdirSync(inner, { recursive: true });
  writeSlice(
    paths,
    'outer',
    makeSliceRecord(mainRoot, 'outer', { worktreePath: outer }),
  );
  writeSlice(
    paths,
    'inner',
    makeSliceRecord(mainRoot, 'inner', { worktreePath: inner }),
  );

  assertSliceError(
    () => resolveExecSlice({ mainRoot, commonDir, cwd: inner }),
    /--slice/,
  );
});

test('buildExecEnv renders templates, adds reserved variables, and overrides inherited values', () => {
  const sandboxConfig = {
    sandbox: {
      env: {
        DB_URL: 'postgresql://user:pass@{ip}:5432/db',
        API_URL: 'http://{ip}:8080/{project}',
        SECRET_TOKEN: '${SECRET}',
        ORDERED: '${PREFIX}-{ip}',
      },
    },
  };
  const sandboxRecord = {
    ip: '127.0.0.7',
    projectName: 'sowa-alpha-abcd1234',
  };
  const env = {
    SECRET: 's3cr3t',
    PREFIX: 'pre{ip}',
    DB_URL: 'inherited-db',
    LOOPBACK_IP: '127.0.0.1',
    COMPOSE_PROJECT_NAME: 'inherited-project',
    UNCHANGED: 'keep-me',
  };

  const rendered = buildExecEnv({ sandboxConfig, sandboxRecord, env });

  assert.equal(rendered.LOOPBACK_IP, '127.0.0.7');
  assert.equal(rendered.COMPOSE_PROJECT_NAME, 'sowa-alpha-abcd1234');
  assert.equal(rendered.DB_URL, 'postgresql://user:pass@127.0.0.7:5432/db');
  assert.equal(rendered.API_URL, 'http://127.0.0.7:8080/sowa-alpha-abcd1234');
  assert.equal(rendered.SECRET_TOKEN, 's3cr3t');
  assert.equal(rendered.ORDERED, 'pre127.0.0.7-127.0.0.7');
  assert.equal(rendered.UNCHANGED, 'keep-me');
  assert.equal(env.LOOPBACK_IP, '127.0.0.1');
  assert.equal(env.DB_URL, 'inherited-db');
});

test('buildExecEnv fails closed naming missing variables and without a sandbox record', () => {
  const sandboxConfig = {
    sandbox: {
      env: {
        TOKEN: '${MISSING_TOKEN}',
      },
    },
  };

  assertSliceError(
    () =>
      buildExecEnv({
        sandboxConfig,
        sandboxRecord: { ip: '127.0.0.7', projectName: 'sowa-alpha-abcd1234' },
        env: {},
      }),
    /MISSING_TOKEN/,
  );

  assertSliceError(
    () =>
      buildExecEnv({
        sandboxConfig,
        sandboxRecord: null,
        env: { PATH: '/bin' },
      }),
    /sandbox record/i,
  );

  const plain = buildExecEnv({
    sandboxConfig: { sandbox: { env: {} } },
    sandboxRecord: null,
    env: { PATH: '/bin', EXISTING: 'value' },
  });
  assert.deepEqual(plain, { PATH: '/bin', EXISTING: 'value' });
});

test('runExecCommand returns the child exit code unchanged', async (t) => {
  const cwd = makeTempDir(t, 'sowa-exec-cwd-');

  const seven = await runExecCommand({
    command: process.execPath,
    args: ['-e', 'process.exit(7)'],
    cwd,
    env: process.env,
  });
  assert.equal(seven, 7);

  const zero = await runExecCommand({
    command: process.execPath,
    args: ['-e', 'process.exit(0)'],
    cwd,
    env: process.env,
  });
  assert.equal(zero, 0);
});

test('runExecCommand passes cwd and environment to the child', async (t) => {
  const cwd = makeTempDir(t, 'sowa-exec-env-');
  const expectedCwd = fs.realpathSync(cwd);
  const script = [
    "const fs = require('node:fs');",
    'const expected = process.argv[1];',
    'if (fs.realpathSync(process.cwd()) !== expected) process.exit(11);',
    "if (process.env.SOWA_TEST_VALUE !== 'hello') process.exit(12);",
    "if (process.env.LOOPBACK_IP !== '127.0.0.9') process.exit(13);",
    'process.exit(0);',
  ].join('\n');

  const code = await runExecCommand({
    command: process.execPath,
    args: ['-e', script, expectedCwd],
    cwd,
    env: {
      ...process.env,
      SOWA_TEST_VALUE: 'hello',
      LOOPBACK_IP: '127.0.0.9',
    },
  });

  assert.equal(code, 0);
});

test('runExecCommand streams stdio, disables shell, and maps signal exit to 1', async (t) => {
  const cwd = makeTempDir(t, 'sowa-exec-spawn-');
  const env = { PATH: '/usr/bin', CUSTOM: 'yes' };
  const calls = [];
  const fakeSpawn = (file, args, options) => {
    calls.push({ file, args, options });
    const child = new EventEmitter();
    process.nextTick(() => child.emit('exit', 3, null));
    return child;
  };

  const code = await runExecCommand({
    command: 'fake-tool',
    args: ['--flag', 'value'],
    cwd,
    env,
    platform: 'linux',
    spawn: fakeSpawn,
  });

  assert.equal(code, 3);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, 'fake-tool');
  assert.deepEqual(calls[0].args, ['--flag', 'value']);
  assert.equal(calls[0].options.stdio, 'inherit');
  assert.equal(calls[0].options.shell, false);
  assert.equal(calls[0].options.cwd, cwd);
  assert.equal(calls[0].options.env, env);

  const signalSpawn = () => {
    const child = new EventEmitter();
    process.nextTick(() => child.emit('exit', null, 'SIGTERM'));
    return child;
  };
  const signalCode = await runExecCommand({
    command: 'fake-tool',
    cwd,
    env,
    platform: 'linux',
    spawn: signalSpawn,
  });
  assert.equal(signalCode, 1);

  const errorSpawn = () => {
    const child = new EventEmitter();
    process.nextTick(() => child.emit('error', new Error('boom')));
    return child;
  };
  await assert.rejects(
    runExecCommand({
      command: 'fake-tool',
      cwd,
      env,
      platform: 'linux',
      spawn: errorSpawn,
    }),
    (err) => {
      assert.ok(err instanceof SliceError);
      assert.match(err.message, /boom/);
      return true;
    },
  );
});

test('resolveCommandForPlatform returns direct invocation outside Windows and for .exe', () => {
  assert.deepEqual(
    resolveCommandForPlatform('node', { platform: 'linux', env: {} }),
    { file: 'node', argsPrefix: [] },
  );
  assert.deepEqual(
    resolveCommandForPlatform('C:\\Tools\\app.exe', { platform: 'win32', env: {} }),
    { file: 'C:\\Tools\\app.exe', argsPrefix: [] },
  );
  assert.deepEqual(
    resolveCommandForPlatform('C:\\Tools\\raw', { platform: 'win32', env: {} }),
    { file: 'C:\\Tools\\raw', argsPrefix: [] },
  );
});

test('resolveCommandForPlatform resolves .cmd shims via PATHEXT and quotes them for cmd.exe', (t) => {
  const base = makeTempDir(t, 'sowa-exec-resolve-');
  const dir = path.join(base, 'dir with space');
  fs.mkdirSync(dir, { recursive: true });
  const shim = path.join(dir, 'shimtool.cmd');
  fs.writeFileSync(shim, '@echo off\r\nexit /b 0\r\n', 'ascii');
  const exe = path.join(dir, 'realtool.exe');
  fs.writeFileSync(exe, 'placeholder', 'ascii');

  const explicit = resolveCommandForPlatform('C:\\Tools\\run.cmd', {
    platform: 'win32',
    env: {},
  });
  assert.equal(explicit.file, 'cmd.exe');
  assert.deepEqual(explicit.argsPrefix.slice(0, 3), ['/d', '/s', '/c']);
  assert.equal(explicit.argsPrefix[3], '"C:\\Tools\\run.cmd"');

  const resolvedShim = resolveCommandForPlatform('shimtool', {
    platform: 'win32',
    env: { PATH: dir, PATHEXT: '.CMD;.EXE' },
  });
  assert.equal(resolvedShim.file, 'cmd.exe');
  assert.deepEqual(resolvedShim.argsPrefix.slice(0, 3), ['/d', '/s', '/c']);
  assert.equal(resolvedShim.argsPrefix[3], `"${shim}"`);

  const resolvedExe = resolveCommandForPlatform('realtool', {
    platform: 'win32',
    env: { PATH: dir, PATHEXT: '.CMD;.EXE' },
  });
  assert.deepEqual(resolvedExe, { file: exe, argsPrefix: [] });
});

test(
  'runExecCommand runs a .cmd shim with preserved arguments and exit code',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const base = makeTempDir(t, 'sowa-exec-shim-');
    const dir = path.join(base, 'dir with space');
    fs.mkdirSync(dir, { recursive: true });
    const shim = path.join(dir, 'shimtool.cmd');
    const lines = [
      '@echo off',
      '>"%~dp0args.txt" echo ONE:%~1',
      '>>"%~dp0args.txt" echo TWO:%~2',
      'exit /b 5',
    ];
    fs.writeFileSync(shim, `${lines.join('\r\n')}\r\n`, 'ascii');

    const directCode = await runExecCommand({
      command: shim,
      args: ['arg with spaces', 'plain'],
      cwd: dir,
      env: process.env,
    });
    assert.equal(directCode, 5);
    const directText = fs.readFileSync(path.join(dir, 'args.txt'), 'utf8');
    assert.match(directText, /ONE:arg with spaces/);
    assert.match(directText, /TWO:plain/);

    fs.unlinkSync(path.join(dir, 'args.txt'));
    const resolvedCode = await runExecCommand({
      command: 'shimtool',
      args: ['first value', 'second'],
      cwd: dir,
      env: {
        ...process.env,
        PATH: `${dir};${process.env.PATH ?? ''}`,
        PATHEXT: '.CMD;.EXE',
      },
    });
    assert.equal(resolvedCode, 5);
    const resolvedText = fs.readFileSync(path.join(dir, 'args.txt'), 'utf8');
    assert.match(resolvedText, /ONE:first value/);
    assert.match(resolvedText, /TWO:second/);
  },
);
