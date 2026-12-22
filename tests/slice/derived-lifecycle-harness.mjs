import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  getBranchTip,
  getGitCommonDir,
  getHead,
  getInfoExcludePath,
} from '../../scripts/slice/git.mjs';
import {
  allocateSandbox as realAllocateSandbox,
  releaseSandboxAllocation as realReleaseSandboxAllocation,
} from '../../scripts/slice/sandbox.mjs';
import {
  readAllocations,
  readSandbox,
  readSlice,
  resolveStatePaths,
} from '../../scripts/slice/state.mjs';
import * as stateModule from '../../scripts/slice/state.mjs';
import { startSlice } from '../../scripts/slice/lifecycle.mjs';

export const STANDARD_COMPOSE = [
  'services:',
  '  postgres:',
  '    image: postgres:16',
  '    container_name: my-postgres',
  '    ports:',
  '      - "8234:5432"',
  '',
].join('\n');

export const DERIVED_BASENAME = '.sowa-compose.generated.yml';
export const SLICE_ID = 'demo-slice';

const FIXED_MS = Date.parse('2026-12-20T10:00:00.000Z');
const PG_TEMPLATE = 'postgresql://u:${PG_PASS}@{ip}:5432/db';

const makeTempDir = (t, prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Best-effort cleanup of temporary fixture directories.
    }
  });
  return dir;
};

const runGitRaw = (cwd, args, { allowFailure = false } = {}) => {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0 && !allowFailure) {
    throw new Error(`git ${args.join(' ')} failed (${result.status}): ${result.stderr}`);
  }
  return result;
};

const writeFile = (root, relPath, content) => {
  const target = path.join(root, ...relPath.split('/'));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
};

const commitAll = (repo, message) => {
  runGitRaw(repo, ['add', '-A']);
  runGitRaw(repo, ['commit', '-m', message]);
};

const makeConfig = ({ onVerifiedClosed, onFailed }) => ({
  worktree: { enabled: true, copy: [] },
  sandbox: {
    enabled: true,
    runtime: 'wsl-podman',
    wsl_distro: null,
    compose_file: 'docker-compose.yml',
    health_service: 'postgres',
    health_timeout: 5,
    env: { PG_URL: PG_TEMPLATE },
    teardown: { on_verified_closed: onVerifiedClosed, on_failed: onFailed },
  },
});

export const createFakeSession = ({ initialDirectory, onMove, onGetDirectory } = {}) => {
  const session = {
    state: { directory: initialDirectory },
    calls: [],
    async getDirectory(sessionId) {
      session.calls.push({ op: 'getDirectory', sessionId });
      if (typeof session.onGetDirectory === 'function') {
        return session.onGetDirectory(sessionId, session.state);
      }
      return session.state.directory;
    },
    async move(sessionId, directory) {
      session.calls.push({ op: 'move', sessionId, directory });
      if (typeof session.onMove === 'function') {
        return session.onMove(sessionId, directory, session.state);
      }
      session.state.directory = directory;
    },
  };
  if (typeof onMove === 'function') session.onMove = onMove;
  if (typeof onGetDirectory === 'function') session.onGetDirectory = onGetDirectory;
  return session;
};

const createFakePortproxy = ({ events = [] } = {}) => {
  const api = {
    calls: [],
    isHelperInstalled: (args) => {
      api.calls.push({ name: 'isHelperInstalled', args });
      return { installed: true, versionMatches: true };
    },
    helperInstallHint: () =>
      'Run "node scripts/slice.mjs portproxy install" from an elevated terminal.',
    syncPortproxy: async (args) => {
      api.calls.push({ name: 'syncPortproxy', args });
      events.push('portproxy-sync');
      return { ownerKey: 'owner', requestId: 1, ok: true, appliedRules: args.rules };
    },
    clearPortproxyRules: async (args) => {
      api.calls.push({ name: 'clearPortproxyRules', args });
      events.push('portproxy-clear');
      return { ownerKey: 'owner', requestId: 2, ok: true, appliedRules: [] };
    },
  };
  return api;
};

const createFakeSandboxRuntime = ({ calls, events = [], onProbe }) => ({
  allocateSandbox: (args) => {
    calls.push({ name: 'allocateSandbox', args });
    events.push('allocate');
    return realAllocateSandbox(args);
  },
  releaseSandboxAllocation: (args) => {
    calls.push({ name: 'releaseSandboxAllocation', args });
    events.push('release');
    return realReleaseSandboxAllocation(args);
  },
  probeSandboxStack: (args) => {
    calls.push({ name: 'probeSandboxStack', args });
    if (onProbe) return onProbe(args);
    return { running: true, expectedServices: ['postgres'], runningServices: ['postgres'] };
  },
  startSandbox: (args) => {
    calls.push({ name: 'startSandbox', args });
    events.push(`start:${String(args.sandboxRecord.ip)}`);
    return { ...args.sandboxRecord, stackStatus: 'running' };
  },
  waitForHealth: (args) => {
    calls.push({ name: 'waitForHealth', args });
    events.push('health');
    return args.sandboxRecord;
  },
  stopSandbox: (args) => {
    calls.push({ name: 'stopSandbox', args });
    events.push(`stop:${args.mode}`);
    return {
      ...args.sandboxRecord,
      stackStatus: args.mode === 'volumes' ? 'destroyed' : 'stopped',
    };
  },
});

export const setupDerivedSliceFixture = async (
  t,
  {
    sliceId = SLICE_ID,
    composeText = STANDARD_COMPOSE,
    onVerifiedClosed = 'volumes',
    onFailed = 'volumes',
    withSession = false,
    extraCommit = true,
  } = {},
) => {
  const repo = makeTempDir(t, 'sowa-derived-repo-');
  runGitRaw(repo, ['init', '-b', 'main']);
  runGitRaw(repo, ['config', 'user.name', 'SOWA Test']);
  runGitRaw(repo, ['config', 'user.email', 'sowa-test@example.com']);
  runGitRaw(repo, ['config', 'commit.gpgsign', 'false']);
  runGitRaw(repo, ['config', 'core.autocrlf', 'false']);
  writeFile(repo, '.gitignore', '.worktrees/\n');
  writeFile(
    repo,
    '.sowa/config.json',
    `${JSON.stringify(makeConfig({ onVerifiedClosed, onFailed }), null, 2)}\n`,
  );
  writeFile(repo, 'docker-compose.yml', composeText);
  writeFile(repo, 'README.md', 'base\n');
  commitAll(repo, 'init');

  const docs = {
    specPath: 'docs/superpowers/specs/demo-design.md',
    planPath: `docs/superpowers/plans/${sliceId}.md`,
    specContent: '# Spec\n',
    planContent: '# Plan\n',
  };
  writeFile(repo, docs.specPath, docs.specContent);
  writeFile(repo, docs.planPath, docs.planContent);
  docs.specBytes = Buffer.from(docs.specContent);
  docs.planBytes = Buffer.from(docs.planContent);

  const stateHome = makeTempDir(t, 'sowa-derived-home-');
  const statePaths = resolveStatePaths(repo, { commonDir: getGitCommonDir(repo) });
  const sandboxCalls = [];
  const events = [];
  const sandboxApi = createFakeSandboxRuntime({ calls: sandboxCalls, events });
  const portproxy = createFakePortproxy({ events });
  const env = { PG_PASS: 'secret-value' };
  const writeSnapshots = [];
  const deps = {
    env,
    stateHome,
    now: () => FIXED_MS,
    sandboxDeps: { probeIp: () => true, probePort: () => true, now: () => FIXED_MS },
    sandbox: sandboxApi,
    portproxy,
    state: {
      writeSlice: (paths, id, record) => {
        writeSnapshots.push(structuredClone(record));
        return stateModule.writeSlice(paths, id, record);
      },
    },
  };

  const integrationBaseSha = getHead(repo);
  const session = withSession
    ? createFakeSession({
        initialDirectory: path.resolve(repo),
        onMove: (sessionIdentifier, directory, state) => {
          state.directory = directory;
        },
      })
    : null;
  const startOptions = {
    mainRoot: repo,
    specPath: docs.specPath,
    planPath: docs.planPath,
    sliceId,
    env,
    stateHome,
    deps,
  };
  if (withSession) {
    startOptions.sessionId = 'session-1';
    startOptions.session = session;
  }
  const started = await startSlice(startOptions);
  const worktreePath = path.join(repo, '.worktrees', sliceId);
  let sliceTip = started.sliceBaseSha;
  if (extraCommit) {
    writeFile(worktreePath, 'work.txt', 'work\n');
    runGitRaw(worktreePath, ['add', '--', 'work.txt']);
    runGitRaw(worktreePath, ['commit', '-m', 'task work']);
    sliceTip = getBranchTip(worktreePath, `feat/${sliceId}`);
  }

  const derivedRel = DERIVED_BASENAME;
  const derivedPath = path.join(worktreePath, ...derivedRel.split('/'));
  const fixtureRunGit = (first, second, third) => {
    if (typeof first === 'string') return runGitRaw(first, second, third);
    return runGitRaw(second?.cwd ?? worktreePath, first, second);
  };

  const fixture = {
    repo,
    worktreePath,
    statePaths,
    stateHome,
    env,
    deps,
    sliceId,
    docs,
    sandboxCalls,
    portproxy,
    session,
    writeSnapshots,
    sliceTip,
    integrationBaseSha,
    derivedRel,
    derivedPath,
    readSliceRecord: () => readSlice(statePaths, sliceId),
    readSandboxRecord: () => readSandbox(statePaths, sliceId),
    readAllocations: () => readAllocations(stateHome),
    readExcludeText: () => {
      const excludePath = getInfoExcludePath(repo);
      return fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : '';
    },
    writeWorktreeFile: (relPath, content) => {
      writeFile(worktreePath, relPath, content);
    },
    commitWorktreeFile: (relPath, content, message = 'worktree update') => {
      writeFile(worktreePath, relPath, content);
      runGitRaw(worktreePath, ['add', '--', relPath]);
      runGitRaw(worktreePath, ['commit', '-m', message]);
      sliceTip = getBranchTip(worktreePath, `feat/${sliceId}`);
      fixture.sliceTip = sliceTip;
      return sliceTip;
    },
    exists: (relPath, root = worktreePath) => {
      const target =
        path.isAbsolute(relPath) || typeof relPath !== 'string'
          ? relPath
          : path.join(root, ...relPath.split('/'));
      return fs.existsSync(target);
    },
    runGit: fixtureRunGit,
  };
  return fixture;
};
