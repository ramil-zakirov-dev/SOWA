import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  BOOTSTRAP_MARKER,
  SESSION_HOOK_NAMES,
  createSessionController,
  createSliceGuard,
  loadAgents,
  loadWorkflowBootstrap,
  registerSliceTools,
  resolveCliInvocation,
  setup,
} from '../../index.js';
import { SliceError } from '../../scripts/slice/errors.mjs';
import { SHELL_TIMEOUT_RULE_MARKER } from '../../scripts/subagents/shell-timeout.mjs';
import {
  getBranchTip,
  getDirty,
  getGitCommonDir,
  getHead,
  removeLocalExclude,
} from '../../scripts/slice/git.mjs';
import {
  readSlice,
  resolveStatePaths,
  writeSlice,
} from '../../scripts/slice/state.mjs';
import {
  abortSlice,
  closeSlice,
  discardSlice,
  startSlice,
} from '../../scripts/slice/lifecycle.mjs';
import { setupDerivedSliceFixture } from './derived-lifecycle-harness.mjs';

const SLICE_ID = 'demo-slice';
const TOOL_NAMES = [
  'sowa_plan_accept',
  'sowa_slice_start',
  'sowa_slice_resume',
  'sowa_slice_close',
  'sowa_slice_abort',
  'sowa_slice_discard',
  'sowa_slice_recover',
  'sowa_slice_status',
];

const silentLogger = { error: () => {}, warn: () => {} };

const makeTempDir = (t, prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() =>
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  );
  return dir;
};

const runGit = (cwd, args, { allowFailure = false } = {}) => {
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

const branchExists = (repo, branch) =>
  runGit(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], {
    allowFailure: true,
  }).status === 0;

const initRepo = (t) => {
  const dir = makeTempDir(t, 'sowa-plugin-repo-');
  runGit(dir, ['init', '-b', 'main']);
  runGit(dir, ['config', 'user.name', 'SOWA Plugin Test']);
  runGit(dir, ['config', 'user.email', 'sowa-plugin-test@example.com']);
  runGit(dir, ['config', 'commit.gpgsign', 'false']);
  runGit(dir, ['config', 'core.autocrlf', 'false']);
  return dir;
};

const writeFile = (root, relPath, content) => {
  const target = path.join(root, ...relPath.split('/'));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
};

const commitAll = (repo, message) => {
  runGit(repo, ['add', '-A']);
  runGit(repo, ['commit', '-m', message]);
};

const makeConfig = () => ({
  worktree: { enabled: true, copy: [] },
  sandbox: {
    enabled: false,
    runtime: 'wsl-podman',
    wsl_distro: null,
    compose_file: 'docker-compose.yml',
    health_service: null,
    health_timeout: 5,
    env: {},
    teardown: { on_verified_closed: 'volumes', on_failed: 'containers' },
  },
});

const setupRepo = (t) => {
  const repo = initRepo(t);
  writeFile(repo, '.gitignore', '.worktrees/\n');
  writeFile(repo, '.sowa/config.json', `${JSON.stringify(makeConfig(), null, 2)}\n`);
  writeFile(repo, 'README.md', 'base\n');
  commitAll(repo, 'init');
  return repo;
};

const createFakeSession = ({ initialDirectory, onMove } = {}) => {
  const session = {
    state: { directory: initialDirectory },
    calls: [],
    async getDirectory(sessionId) {
      session.calls.push({ op: 'getDirectory', sessionId });
      return session.state.directory;
    },
    async move(sessionId, directory) {
      session.calls.push({ op: 'move', sessionId, directory });
      if (typeof onMove === 'function') {
        return onMove(sessionId, directory, session.state);
      }
      session.state.directory = directory;
    },
  };
  return session;
};

const setupStartedSlice = async (t, { confirmMove = true } = {}) => {
  const repo = setupRepo(t);
  const specRel = 'docs/superpowers/specs/demo-design.md';
  const planRel = `docs/superpowers/plans/${SLICE_ID}.md`;
  writeFile(repo, specRel, '# Spec\n');
  writeFile(repo, planRel, '# Plan\n');
  const stateHome = makeTempDir(t, 'sowa-plugin-home-');
  const session = createFakeSession({
    initialDirectory: path.resolve(repo),
    onMove: confirmMove
      ? (sessionId, directory, state) => {
          state.directory = directory;
        }
      : () => {},
  });
  const record = await startSlice({
    mainRoot: repo,
    specPath: specRel,
    planPath: planRel,
    sliceId: SLICE_ID,
    sessionId: 'session-1',
    session,
    env: {},
    stateHome,
  });
  const commonDir = getGitCommonDir(repo);
  const paths = resolveStatePaths(repo, { commonDir });
  return {
    repo,
    specRel,
    planRel,
    stateHome,
    session,
    record,
    paths,
    worktreePath: path.resolve(record.worktreePath),
  };
};

const createPluginSession = ({ initialDirectory }) => {
  const state = { directory: initialDirectory, getCalls: [], moveCalls: [] };
  const api = {
    async get(request) {
      state.getCalls.push(request);
      return { data: { id: request.sessionID, location: { directory: state.directory } } };
    },
    async move(request) {
      state.moveCalls.push(request);
      state.directory = request.directory;
      return {
        data: { id: request.sessionID, location: { directory: request.directory } },
      };
    },
  };
  return { state, api };
};

const readToolContent = (result) => {
  assert.equal(result !== null && typeof result === 'object' && !Array.isArray(result), true);
  assert.equal(typeof result.content, 'string');
  assert.equal('output' in result, false);
  return result.content;
};

const errorLogger = () => {
  const errors = [];
  const warns = [];
  return {
    errors,
    warns,
    logger: {
      error: (...args) => errors.push(args),
      warn: (...args) => warns.push(args),
    },
  };
};

test('resolveCliInvocation returns an absolute quoted node CLI command', () => {
  const invocation = resolveCliInvocation();
  const match = invocation.match(/^node "(.+)"$/);
  assert.ok(match, `unexpected invocation: ${invocation}`);
  const cliPath = match[1];
  assert.ok(path.isAbsolute(cliPath));
  assert.equal(path.basename(cliPath), 'slice.mjs');
  assert.equal(path.basename(path.dirname(cliPath)), 'scripts');
  assert.equal(fs.existsSync(cliPath), true);

  const customRoot = path.resolve(os.tmpdir(), 'sowa custom root');
  assert.equal(
    resolveCliInvocation(customRoot),
    `node "${path.resolve(customRoot, 'scripts', 'slice.mjs')}"`,
  );
});

test('loadAgents replaces {{SOWA_CLI}} in agent prompts at load time', (t) => {
  const root = makeTempDir(t, 'sowa-plugin-root-');
  const agentsDir = makeTempDir(t, 'sowa-plugin-agents-');
  writeFile(
    agentsDir,
    'placeholder.md',
    [
      '---',
      'description: Placeholder agent',
      'mode: subagent',
      '---',
      '',
      'Run {{SOWA_CLI}} slice status.',
      'Then {{SOWA_CLI}} slice recover --slice demo.',
      '',
    ].join('\n'),
  );
  const cli = resolveCliInvocation(root);
  const basePrompt = `Run ${cli} slice status.\nThen ${cli} slice recover --slice demo.`;
  const agents = loadAgents(agentsDir, { sowaRoot: root });
  assert.equal(agents.length, 1);
  assert.ok(agents[0].prompt.startsWith(`${basePrompt}\n\n---\n\n`));
  assert.ok(agents[0].prompt.includes(SHELL_TIMEOUT_RULE_MARKER));
  assert.ok(agents[0].prompt.includes(basePrompt));
  assert.equal(JSON.stringify(agents).includes('{{SOWA_CLI}}'), false);
});

test('loadWorkflowBootstrap replaces {{SOWA_CLI}} and keys cache by resolved CLI', (t) => {
  const rootA = path.resolve(os.tmpdir(), 'sowa-plugin-workflow-a');
  const rootB = path.resolve(os.tmpdir(), 'sowa-plugin-workflow-b');
  const workflowFile = path.join(makeTempDir(t, 'sowa-plugin-workflow-'), 'workflow.md');
  fs.writeFileSync(
    workflowFile,
    '# Rules\nUse {{SOWA_CLI}} slice start.\nAgain: {{SOWA_CLI}}\n',
  );

  const cliA = resolveCliInvocation(rootA);
  const cliB = resolveCliInvocation(rootB);
  const bootstrapA = loadWorkflowBootstrap(workflowFile, { sowaRoot: rootA });
  assert.ok(bootstrapA.startsWith(`${BOOTSTRAP_MARKER}\n`));
  assert.equal(
    bootstrapA,
    `${BOOTSTRAP_MARKER}\n# Rules\nUse ${cliA} slice start.\nAgain: ${cliA}`,
  );
  assert.equal(bootstrapA.includes('{{SOWA_CLI}}'), false);
  assert.equal(loadWorkflowBootstrap(workflowFile, { sowaRoot: rootA }), bootstrapA);

  const bootstrapB = loadWorkflowBootstrap(workflowFile, { sowaRoot: rootB });
  assert.equal(
    bootstrapB,
    `${BOOTSTRAP_MARKER}\n# Rules\nUse ${cliB} slice start.\nAgain: ${cliB}`,
  );
  assert.notEqual(bootstrapA, bootstrapB);
});

test('createSessionController unwraps wrapped and direct session results and moves sessions', async (t) => {
  const dirA = makeTempDir(t, 'sowa-plugin-session-a-');
  const dirB = makeTempDir(t, 'sowa-plugin-session-b-');
  const missingDir = path.join(dirA, 'missing-directory');
  const calls = [];
  let mode = 'wrapped';
  const ctx = {
    session: {
      async get(request) {
        calls.push({ op: 'get', request });
        if (mode === 'wrapped') {
          return { data: { id: request.sessionID, location: { directory: dirA } } };
        }
        if (mode === 'direct') {
          return { id: request.sessionID, location: { directory: dirB } };
        }
        if (mode === 'wrong-id') {
          return { data: { id: 'other', location: { directory: dirA } } };
        }
        if (mode === 'error') {
          return { error: 'lookup exploded' };
        }
        if (mode === 'response-not-ok') {
          return { response: { ok: false, error: 'not ok' } };
        }
        if (mode === 'ok-false') {
          return { ok: false };
        }
        if (mode === 'top-level-directory') {
          return { data: { id: request.sessionID, directory: dirA } };
        }
        if (mode === 'missing-directory') {
          return {
            data: { id: request.sessionID, location: { directory: missingDir } },
          };
        }
        if (mode === 'move-error') {
          return { id: request.sessionID, location: { directory: dirA } };
        }
        return null;
      },
      async move(request) {
        calls.push({ op: 'move', request });
        if (mode === 'move-error') return { error: 'move exploded' };
        if (mode === 'move-response-not-ok') return { response: { ok: false } };
        return { data: { id: request.sessionID, location: { directory: request.directory } } };
      },
    },
  };
  const controller = createSessionController(ctx);

  assert.equal(await controller.getDirectory('sess-1'), dirA);
  assert.deepEqual(calls.at(-1), { op: 'get', request: { sessionID: 'sess-1' } });

  mode = 'direct';
  assert.equal(await controller.getDirectory('sess-2'), dirB);

  mode = 'wrong-id';
  await assert.rejects(controller.getDirectory('sess-3'), /identity|session/i);

  mode = 'error';
  await assert.rejects(controller.getDirectory('sess-4'), /lookup exploded|lookup failed/i);

  mode = 'response-not-ok';
  await assert.rejects(controller.getDirectory('sess-5'), /lookup failed|not ok/i);

  mode = 'ok-false';
  await assert.rejects(controller.getDirectory('sess-6'), /failed/i);

  mode = 'top-level-directory';
  await assert.rejects(controller.getDirectory('sess-7'), /location\.directory/i);

  mode = 'missing-directory';
  await assert.rejects(
    controller.getDirectory('sess-8'),
    /does not exist|not a directory/i,
  );

  mode = 'wrapped';
  await controller.move('sess-1', '/target/dir');
  assert.deepEqual(calls.at(-1), {
    op: 'move',
    request: { sessionID: 'sess-1', directory: '/target/dir' },
  });

  mode = 'move-error';
  await assert.rejects(controller.move('sess-1', '/target/dir'), /move exploded/i);

  mode = 'move-response-not-ok';
  await assert.rejects(controller.move('sess-1', '/target/dir'), /move failed/i);
});

test('createSessionController fails closed when session methods are missing', async () => {
  const controller = createSessionController({ session: {} });
  assert.deepEqual(controller.capabilities, { getDirectory: false, move: false });
  await assert.rejects(
    controller.getDirectory('sess-1'),
    /session\.get.*require|require.*session\.get/i,
  );
  await assert.rejects(controller.move('sess-1', '/target'), /session\.move.*unavailable/i);

  const noSession = createSessionController({});
  assert.deepEqual(noSession.capabilities, { getDirectory: false, move: false });
  await assert.rejects(
    noSession.getDirectory('sess-1'),
    /session\.get.*require|require.*session\.get/i,
  );
  await assert.rejects(noSession.move('sess-1', '/target'), /session\.move.*unavailable/i);

  const capable = createSessionController({
    session: {
      get: async () => ({
        data: { id: 'sess-1', location: { directory: path.resolve(os.tmpdir()) } },
      }),
      move: async () => {},
    },
  });
  assert.deepEqual(capable.capabilities, { getDirectory: true, move: true });
});

test('startSlice rejects session wrappers without host move/get capabilities before any mutation', async (t) => {
  const repo = setupRepo(t);
  const specRel = 'docs/spec.md';
  const planRel = 'docs/plan.md';
  writeFile(repo, specRel, '# Spec\n');
  writeFile(repo, planRel, '# Plan\n');
  const stateHome = makeTempDir(t, 'sowa-plugin-cap-home-');
  const controller = createSessionController({ session: {} });

  await assert.rejects(
    startSlice({
      mainRoot: repo,
      specPath: specRel,
      planPath: planRel,
      sliceId: SLICE_ID,
      sessionId: 'session-1',
      session: controller,
      env: {},
      stateHome,
    }),
    (err) => {
      assert.ok(err instanceof SliceError);
      assert.equal(err.code, 'SESSION_CAPABILITY_MISSING');
      assert.match(err.message, /capabilit/i);
      return true;
    },
  );

  const commonDir = getGitCommonDir(repo);
  const paths = resolveStatePaths(repo, { commonDir });
  assert.equal(fs.existsSync(path.join(repo, '.worktrees', SLICE_ID)), false);
  assert.equal(readSlice(paths, SLICE_ID, null), null);
  assert.equal(fs.existsSync(path.join(repo, ...specRel.split('/'))), true);
  assert.equal(fs.existsSync(path.join(repo, ...planRel.split('/'))), true);
  assert.equal(branchExists(repo, `feat/${SLICE_ID}`), false);
});

test('registerSliceTools warns and returns empty when tool.transform is unavailable', async () => {
  const { logger, warns } = errorLogger();
  const result = await registerSliceTools({}, { logger });
  assert.deepEqual(result.registered, []);
  assert.ok(warns.some((args) => String(args[0]).includes('tool.transform')));
});

test('registerSliceTools registers eight tools with JSON input schemas', async () => {
  const definitions = new Map();
  const ctx = {
    tool: {
      transform: async (fn) => {
        fn({
          add: (def) => definitions.set(def.name, def),
        });
      },
    },
  };
  const result = await registerSliceTools(ctx, { logger: silentLogger, deps: {} });
  assert.deepEqual(result.registered, TOOL_NAMES);
  assert.deepEqual([...definitions.keys()], TOOL_NAMES);

  for (const def of definitions.values()) {
    assert.equal(typeof def.name, 'string');
    assert.equal(typeof def.description, 'string');
    assert.ok(def.description.length > 10);
    assert.equal(typeof def.execute, 'function');
    assert.deepEqual(def.options, { codemode: false });
    assert.equal('inputSchema' in def, false);
    assert.equal(def.input.type, 'object');
    assert.equal(typeof def.input.properties, 'object');
    assert.ok(Array.isArray(def.input.required));
    assert.equal(def.input.additionalProperties, false);
  }

  assert.deepEqual(
    Object.keys(definitions.get('sowa_plan_accept').input.properties).sort(),
    ['plan', 'sliceId', 'spec'],
  );
  assert.deepEqual(definitions.get('sowa_plan_accept').input.required, [
    'spec',
    'plan',
  ]);
  assert.deepEqual(
    Object.keys(definitions.get('sowa_slice_start').input.properties).sort(),
    ['plan', 'sliceId', 'spec'],
  );
  assert.deepEqual(definitions.get('sowa_slice_start').input.required, [
    'spec',
    'plan',
  ]);

  for (const name of [
    'sowa_slice_resume',
    'sowa_slice_close',
    'sowa_slice_abort',
    'sowa_slice_recover',
  ]) {
    assert.deepEqual(Object.keys(definitions.get(name).input.properties), [
      'sliceId',
    ]);
    assert.deepEqual(definitions.get(name).input.required, ['sliceId']);
  }

  assert.deepEqual(
    Object.keys(definitions.get('sowa_slice_discard').input.properties).sort(),
    ['force', 'sliceId'],
  );
  assert.deepEqual(definitions.get('sowa_slice_discard').input.required, [
    'sliceId',
  ]);
  assert.equal(
    definitions.get('sowa_slice_discard').input.properties.force.type,
    'boolean',
  );

  assert.deepEqual(Object.keys(definitions.get('sowa_slice_status').input.properties), [
    'sliceId',
  ]);
  assert.deepEqual(definitions.get('sowa_slice_status').input.required, []);
});

test('slice tools forward canonical inputs and session adapters to lifecycle helpers', async (t) => {
  const definitions = new Map();
  const repoRoot = makeTempDir(t, 'sowa-plugin-tool-repo-');
  const contextSession = {
    getCalls: [],
    moveCalls: [],
    async get(request) {
      contextSession.getCalls.push(request);
      return { data: { id: request.sessionID, location: { directory: repoRoot } } };
    },
    async move(request) {
      contextSession.moveCalls.push(request);
      return {
        data: { id: request.sessionID, location: { directory: request.directory } },
      };
    },
  };
  const ctx = {
    tool: {
      transform: async (fn) => {
        fn({ add: (def) => definitions.set(def.name, def) });
      },
    },
    session: contextSession,
  };

  const stateHome = path.resolve(os.tmpdir(), 'sowa-plugin-tool-state');
  const env = { SOWA_TEST_ENV: '1' };
  const calls = [];
  const lifecycle = {};
  for (const fnName of [
    'acceptPlan',
    'startSlice',
    'resumeSlice',
    'closeSlice',
    'abortSlice',
    'discardSlice',
    'recoverSlice',
    'listStatus',
  ]) {
    lifecycle[fnName] = async (args) => {
      calls.push({ name: fnName, args });
      if (fnName === 'acceptPlan') {
        return {
          mode: 'direct',
          sliceId: 'canonical-demo',
          specPath: args.specPath,
          planPath: args.planPath,
          docsCommit: 'a'.repeat(40),
        };
      }
      if (fnName === 'startSlice') {
        return {
          sliceId: 'canonical-demo',
          phase: 'active',
          pendingMove: null,
          worktreePath: path.join(repoRoot, '.worktrees', 'canonical-demo'),
          branch: 'feat/canonical-demo',
        };
      }
      if (fnName === 'listStatus') {
        if (args.sliceId) {
          return [{ sliceId: args.sliceId, phase: 'active', pendingMove: null }];
        }
        return [
          { sliceId: 'alpha', phase: 'active', pendingMove: null },
          { sliceId: 'beta', phase: 'aborted', pendingMove: null },
        ];
      }
      return {
        sliceId: args.sliceId,
        phase:
          fnName === 'abortSlice'
            ? 'aborted'
            : fnName === 'closeSlice'
              ? 'closing_return_session'
              : 'active',
        pendingMove: null,
      };
    };
  }
  const deps = { mainRoot: repoRoot, env, stateHome, lifecycle };
  await registerSliceTools(ctx, { logger: silentLogger, deps });
  const toolContext = {
    sessionID: 'session-42',
    worktree: path.resolve(os.tmpdir(), 'sowa-plugin-v1-worktree'),
    directory: path.resolve(os.tmpdir(), 'sowa-plugin-v1-directory'),
  };

  const startText = readToolContent(
    await definitions
      .get('sowa_slice_start')
      .execute({ spec: 'docs/spec.md', plan: 'docs/plan.md' }, toolContext),
  );
  assert.match(startText, /canonical-demo/);
  const acceptText = readToolContent(
    await definitions
      .get('sowa_plan_accept')
      .execute({ spec: 'docs/spec.md', plan: 'docs/plan.md', sliceId: 'My Slice' }, toolContext),
  );
  assert.match(acceptText, /Plan accepted: slice canonical-demo/);
  assert.match(acceptText, /Mode: direct/);
  assert.match(acceptText, /Docs commit: a{40}/);
  assert.match(acceptText, /Spec: .*docs[\\/]spec\.md/);
  assert.match(acceptText, /Plan: .*docs[\\/]plan\.md/);
  const acceptCall = calls.find((call) => call.name === 'acceptPlan');
  assert.equal(acceptCall.args.mainRoot, repoRoot);
  assert.equal(acceptCall.args.inputRoot, repoRoot);
  assert.equal(acceptCall.args.specPath, path.resolve(repoRoot, 'docs/spec.md'));
  assert.equal(acceptCall.args.planPath, path.resolve(repoRoot, 'docs/plan.md'));
  assert.equal(acceptCall.args.sliceId, 'My Slice');
  assert.equal(acceptCall.args.sessionId, 'session-42');
  assert.equal(acceptCall.args.env, env);
  assert.equal(acceptCall.args.stateHome, stateHome);
  const startCall = calls.find((call) => call.name === 'startSlice');
  assert.equal(startCall.args.mainRoot, repoRoot);
  assert.equal(startCall.args.inputRoot, repoRoot);
  assert.equal(startCall.args.specPath, path.resolve(repoRoot, 'docs/spec.md'));
  assert.equal(startCall.args.planPath, path.resolve(repoRoot, 'docs/plan.md'));
  assert.equal('sliceId' in startCall.args, false);
  assert.equal(startCall.args.sessionId, 'session-42');
  assert.equal(startCall.args.env, env);
  assert.equal(startCall.args.stateHome, stateHome);
  assert.equal(typeof startCall.args.session.getDirectory, 'function');
  assert.equal(typeof startCall.args.session.move, 'function');
  assert.equal(await startCall.args.session.getDirectory('session-42'), repoRoot);
  assert.deepEqual(contextSession.getCalls.at(-1), { sessionID: 'session-42' });
  await startCall.args.session.move('session-42', '/next/dir');
  assert.deepEqual(contextSession.moveCalls.at(-1), {
    sessionID: 'session-42',
    directory: '/next/dir',
  });

  const startWithIdText = readToolContent(
    await definitions
      .get('sowa_slice_start')
      .execute({ spec: 'docs/spec.md', plan: 'docs/plan.md', sliceId: 'My Slice' }, toolContext),
  );
  assert.match(startWithIdText, /canonical-demo/);
  const startWithIdCall = calls.filter((call) => call.name === 'startSlice')[1];
  assert.equal(startWithIdCall.args.sliceId, 'My Slice');
  assert.equal(startWithIdCall.args.specPath, path.resolve(repoRoot, 'docs/spec.md'));

  for (const [toolName, fnName] of [
    ['sowa_slice_resume', 'resumeSlice'],
    ['sowa_slice_close', 'closeSlice'],
    ['sowa_slice_abort', 'abortSlice'],
    ['sowa_slice_recover', 'recoverSlice'],
  ]) {
    const text = readToolContent(
      await definitions.get(toolName).execute({ sliceId: 'demo-slice' }, toolContext),
    );
    assert.match(text, /demo-slice/);
    const call = calls.find((entry) => entry.name === fnName);
    assert.equal(call.args.mainRoot, repoRoot);
    assert.equal(call.args.sliceId, 'demo-slice');
    assert.equal(call.args.sessionId, 'session-42');
    assert.equal(typeof call.args.session.getDirectory, 'function');
    assert.equal(typeof call.args.session.move, 'function');
    assert.equal(call.args.env, env);
    assert.equal(call.args.stateHome, stateHome);
  }

  const discardText = readToolContent(
    await definitions
      .get('sowa_slice_discard')
      .execute({ sliceId: 'demo-slice', force: true }, toolContext),
  );
  assert.match(discardText, /demo-slice/);
  const discardCall = calls.find((entry) => entry.name === 'discardSlice');
  assert.equal(discardCall.args.sliceId, 'demo-slice');
  assert.equal(discardCall.args.force, true);
  assert.equal(discardCall.args.sessionId, 'session-42');

  const statusAllText = readToolContent(
    await definitions.get('sowa_slice_status').execute({}, {}),
  );
  const statusAll = JSON.parse(statusAllText);
  assert.deepEqual(
    statusAll.map((row) => row.sliceId),
    ['alpha', 'beta'],
  );
  const statusAllCall = calls.find((entry) => entry.name === 'listStatus' && !entry.args.sliceId);
  assert.equal(statusAllCall.args.mainRoot, repoRoot);
  assert.equal(statusAllCall.args.session, undefined);
  assert.equal(statusAllCall.args.sessionId, undefined);

  const statusOneText = readToolContent(
    await definitions.get('sowa_slice_status').execute({ sliceId: 'demo-slice' }, {}),
  );
  const statusOne = JSON.parse(statusOneText);
  assert.equal(statusOne.sliceId, 'demo-slice');
  const statusOneCall = calls
    .filter((entry) => entry.name === 'listStatus')
    .find((entry) => entry.args.sliceId === 'demo-slice');
  assert.equal(statusOneCall.args.mainRoot, repoRoot);
});

test('slice start and resume tool content appends warning lines', async (t) => {
  const definitions = new Map();
  const repoRoot = makeTempDir(t, 'sowa-plugin-warning-repo-');
  const ctx = {
    tool: {
      transform: async (fn) => {
        fn({ add: (def) => definitions.set(def.name, def) });
      },
    },
    session: {
      get: async ({ sessionID }) => ({
        data: { id: sessionID, location: { directory: repoRoot } },
      }),
      move: async () => {},
    },
  };
  const lifecycle = {
    startSlice: async () => ({
      sliceId: 'canonical-demo',
      phase: 'active',
      warnings: ['warning one'],
    }),
    resumeSlice: async () => ({
      sliceId: 'demo-slice',
      phase: 'active',
      warnings: ['warning two'],
    }),
  };
  await registerSliceTools(ctx, {
    logger: silentLogger,
    deps: { mainRoot: repoRoot, lifecycle },
  });
  const toolContext = { sessionID: 'session-42' };

  const startText = readToolContent(
    await definitions
      .get('sowa_slice_start')
      .execute({ spec: 'docs/spec.md', plan: 'docs/plan.md' }, toolContext),
  );
  assert.match(startText, /phase active/);
  assert.equal(startText.endsWith('\nWarning: warning one'), true);

  const resumeText = readToolContent(
    await definitions
      .get('sowa_slice_resume')
      .execute({ sliceId: 'demo-slice' }, toolContext),
  );
  assert.match(resumeText, /phase active/);
  assert.equal(resumeText.endsWith('\nWarning: warning two'), true);
});

test('slice close and recover tool content appends warning lines for deleted results', async (t) => {
  const definitions = new Map();
  const repoRoot = makeTempDir(t, 'sowa-plugin-deleted-warning-repo-');
  const ctx = {
    tool: {
      transform: async (fn) => {
        fn({ add: (def) => definitions.set(def.name, def) });
      },
    },
    session: {
      get: async ({ sessionID }) => ({
        data: { id: sessionID, location: { directory: repoRoot } },
      }),
      move: async () => {},
    },
  };
  const lifecycle = {
    closeSlice: async () => ({ deleted: true, warnings: ['warning close'] }),
    recoverSlice: async () => ({ deleted: true, warnings: ['warning recover'] }),
  };
  await registerSliceTools(ctx, {
    logger: silentLogger,
    deps: { mainRoot: repoRoot, lifecycle },
  });
  const toolContext = { sessionID: 'session-42' };

  const closeText = readToolContent(
    await definitions.get('sowa_slice_close').execute({ sliceId: 'demo-slice' }, toolContext),
  );
  assert.equal(closeText, 'Slice demo-slice: closed; record removed\nWarning: warning close');

  const recoverText = readToolContent(
    await definitions.get('sowa_slice_recover').execute({ sliceId: 'demo-slice' }, toolContext),
  );
  assert.equal(
    recoverText,
    'Slice demo-slice: recovered; record removed\nWarning: warning recover',
  );
});

test('slice tools resolve mainRoot from V2 session location and injected roots', async (t) => {
  const makeStatusDefinitions = async ({
    ctx = {},
    resolveMainRoot,
    listStatus,
    ...deps
  }) => {
    const definitions = new Map();
    await registerSliceTools(
      {
        ...ctx,
        tool: {
          transform: async (fn) => {
            fn({ add: (def) => definitions.set(def.name, def) });
          },
        },
      },
      {
        logger: silentLogger,
        deps: {
          ...deps,
          ...(resolveMainRoot ? { resolveMainRoot } : {}),
          lifecycle: { listStatus },
        },
      },
    );
    return definitions;
  };

  const expectedMain = makeTempDir(t, 'sowa-plugin-v2-main-');
  let resolvedFrom = null;
  let sessionGets = 0;
  let sessionDir = null;
  const statusCalls = [];
  const statusLifecycle = async (args) => {
    statusCalls.push(args);
    return [];
  };
  const resolveMainRoot = (candidate) => {
    resolvedFrom = candidate;
    return expectedMain;
  };
  const ctxWithSession = {
    session: {
      async get(request) {
        sessionGets += 1;
        return {
          data: { id: request.sessionID, location: { directory: sessionDir } },
        };
      },
      async move() {},
    },
  };

  // (a) session location in a subdirectory of a git directory repository.
  const repoRoot = makeTempDir(t, 'sowa-plugin-v2-repo-');
  fs.mkdirSync(path.join(repoRoot, '.git'), { recursive: true });
  const nestedDir = path.join(repoRoot, 'packages', 'app');
  fs.mkdirSync(nestedDir, { recursive: true });
  sessionDir = nestedDir;

  const definitions = await makeStatusDefinitions({
    ctx: ctxWithSession,
    resolveMainRoot,
    listStatus: statusLifecycle,
  });
  const nestedResult = await definitions
    .get('sowa_slice_status')
    .execute({}, { sessionID: 'session-a' });
  assert.deepEqual(JSON.parse(readToolContent(nestedResult)), []);
  assert.equal(resolvedFrom, path.resolve(repoRoot));
  assert.equal(statusCalls.at(-1).mainRoot, path.resolve(expectedMain));
  assert.equal(sessionGets, 1);

  // (b) session location inside a linked worktree with a .git file.
  const worktreeRoot = makeTempDir(t, 'sowa-plugin-v2-worktree-');
  fs.writeFileSync(path.join(worktreeRoot, '.git'), 'gitdir: /tmp/main/.git/worktrees/demo\n');
  const worktreeNested = path.join(worktreeRoot, 'src');
  fs.mkdirSync(worktreeNested, { recursive: true });
  sessionDir = worktreeNested;
  const worktreeResult = await definitions
    .get('sowa_slice_status')
    .execute({}, { sessionID: 'session-b' });
  assert.deepEqual(JSON.parse(readToolContent(worktreeResult)), []);
  assert.equal(resolvedFrom, path.resolve(worktreeRoot));
  assert.equal(statusCalls.at(-1).mainRoot, path.resolve(expectedMain));
  assert.equal(sessionGets, 2);

  // (c) deps.projectRoot wins over deps.cwd and session lookup; deps.cwd wins over session lookup.
  const projectRoot = makeTempDir(t, 'sowa-plugin-v2-project-');
  const cwdRoot = makeTempDir(t, 'sowa-plugin-v2-cwd-');
  let rootSessionGets = 0;
  const throwingSession = {
    async get() {
      rootSessionGets += 1;
      throw new Error('session lookup must not run');
    },
    async move() {},
  };

  const projectDefinitions = await makeStatusDefinitions({
    ctx: { session: throwingSession },
    resolveMainRoot,
    listStatus: statusLifecycle,
    projectRoot,
    cwd: cwdRoot,
  });
  const projectResult = await projectDefinitions
    .get('sowa_slice_status')
    .execute({}, {});
  assert.deepEqual(JSON.parse(readToolContent(projectResult)), []);
  assert.equal(resolvedFrom, path.resolve(projectRoot));
  assert.equal(statusCalls.at(-1).mainRoot, path.resolve(expectedMain));
  assert.equal(rootSessionGets, 0);

  const cwdDefinitions = await makeStatusDefinitions({
    ctx: { session: throwingSession },
    resolveMainRoot,
    listStatus: statusLifecycle,
    cwd: cwdRoot,
  });
  const cwdResult = await cwdDefinitions.get('sowa_slice_status').execute({}, {});
  assert.deepEqual(JSON.parse(readToolContent(cwdResult)), []);
  assert.equal(resolvedFrom, path.resolve(cwdRoot));
  assert.equal(statusCalls.at(-1).mainRoot, path.resolve(expectedMain));
  assert.equal(rootSessionGets, 0);

  // (d) deps.mainRoot string short-circuits without session resolution.
  const mainRoot = makeTempDir(t, 'sowa-plugin-v2-mainroot-');
  let resolverCalls = 0;
  const shortCircuitDefinitions = await makeStatusDefinitions({
    ctx: { session: throwingSession },
    mainRoot,
    resolveMainRoot: () => {
      resolverCalls += 1;
      throw new Error('resolver must not run');
    },
    listStatus: statusLifecycle,
  });
  const shortCircuitResult = await shortCircuitDefinitions
    .get('sowa_slice_status')
    .execute({}, {});
  assert.deepEqual(JSON.parse(readToolContent(shortCircuitResult)), []);
  assert.equal(statusCalls.at(-1).mainRoot, path.resolve(mainRoot));
  assert.equal(resolverCalls, 0);
  assert.equal(rootSessionGets, 0);

  // (e) status without a session context or configured root rejects.
  const unconfiguredDefinitions = await makeStatusDefinitions({
    ctx: {},
    listStatus: statusLifecycle,
  });
  await assert.rejects(
    () => unconfiguredDefinitions.get('sowa_slice_status').execute({}, {}),
    /requires a session context or a configured project root/i,
  );
});

test('slice tools return actionable errors and require a session for session-bound actions', async () => {
  const definitions = new Map();
  const calls = [];
  const ctx = {
    tool: {
      transform: async (fn) => {
        fn({ add: (def) => definitions.set(def.name, def) });
      },
    },
    session: {
      get: async ({ sessionID }) => ({
        data: { id: sessionID, location: { directory: path.resolve(os.tmpdir()) } },
      }),
      move: async () => {},
    },
  };
  await registerSliceTools(ctx, {
    logger: silentLogger,
    deps: {
      mainRoot: path.resolve(os.tmpdir(), 'sowa-plugin-tool-errors'),
      lifecycle: {
        resumeSlice: async () => {
          calls.push('resume');
          throw new SliceError('Slice "missing" cannot resume because it does not exist', {
            code: 'SLICE_NOT_FOUND',
          });
        },
        closeSlice: async () => {
          calls.push('close');
          throw new Error('unexpected cleanup failure');
        },
      },
    },
  });

  await assert.rejects(
    () =>
      definitions
        .get('sowa_slice_resume')
        .execute({ sliceId: 'missing' }, { sessionID: 'session-1' }),
    (err) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /missing.*resume|does not exist/i);
      assert.equal(err.code, 'SLICE_NOT_FOUND');
      return true;
    },
  );

  await assert.rejects(
    () =>
      definitions
        .get('sowa_slice_close')
        .execute({ sliceId: 'demo-slice' }, { sessionID: 'session-1' }),
    /sowa_slice_close failed: unexpected cleanup failure/,
  );

  await assert.rejects(
    () =>
      definitions
        .get('sowa_slice_resume')
        .execute({ sliceId: 'demo-slice' }, {}),
    /session.*sessionID/i,
  );
  await assert.rejects(
    () => definitions.get('sowa_slice_resume').execute({}, { sessionID: 'session-1' }),
    /sliceId/i,
  );
  await assert.rejects(
    () =>
      definitions
        .get('sowa_slice_start')
        .execute({ spec: 'spec.md' }, { sessionID: 'session-1' }),
    /plan/i,
  );
  await assert.rejects(
    () =>
      definitions
        .get('sowa_slice_discard')
        .execute({ sliceId: 'demo-slice', force: 'yes' }, { sessionID: 'session-1' }),
    /force.*boolean/i,
  );
  assert.equal(calls.includes('resume'), true);
});

test('createSliceGuard returns silently when no slice is bound', async () => {
  let getCalled = false;
  let boundaryCalled = false;
  const guard = createSliceGuard({
    ctx: {
      session: {
        async get() {
          getCalled = true;
          throw new Error('must not be called');
        },
        async move() {
          throw new Error('must not be called');
        },
      },
    },
    deps: {
      mainRoot: path.resolve(os.tmpdir(), 'sowa-plugin-guard-unbound'),
      isSessionBound: async () => false,
      lifecycle: {
        handleSessionBoundary: async () => {
          boundaryCalled = true;
          return { blocked: 'should not happen' };
        },
      },
    },
    logger: silentLogger,
  });
  await guard({ sessionID: 'session-1', messages: [] });
  assert.equal(getCalled, false);
  assert.equal(boundaryCalled, false);
});

test('createSliceGuard delegates bound sessions and propagates blocked results', async (t) => {
  const stubMainRoot = path.resolve(os.tmpdir(), 'sowa-plugin-guard-stub-main');
  const boundDir = makeTempDir(t, 'sowa-plugin-guard-bound-');
  const boundaryCalls = [];
  const getCalls = [];
  const guard = createSliceGuard({
    ctx: {
      session: {
        async get(request) {
          getCalls.push(request);
          return { data: { id: request.sessionID, location: { directory: boundDir } } };
        },
        async move() {},
      },
    },
    deps: {
      mainRoot: stubMainRoot,
      isSessionBound: async () => true,
      env: { GUARD_ENV: 'yes' },
      stateHome: path.resolve(os.tmpdir(), 'sowa-plugin-guard-state'),
      lifecycle: {
        handleSessionBoundary: async (options) => {
          boundaryCalls.push(options);
          return { blocked: 'guard blocked generation' };
        },
      },
    },
    logger: silentLogger,
  });

  await assert.rejects(
    () => guard({ session: { id: 'session-1' }, messages: [] }),
    /guard blocked generation/,
  );
  assert.equal(boundaryCalls.length, 1);
  assert.equal(boundaryCalls[0].mainRoot, stubMainRoot);
  assert.equal(boundaryCalls[0].sessionId, 'session-1');
  assert.equal(boundaryCalls[0].directory, boundDir);
  assert.equal(boundaryCalls[0].env.GUARD_ENV, 'yes');
  assert.equal(
    boundaryCalls[0].stateHome,
    path.resolve(os.tmpdir(), 'sowa-plugin-guard-state'),
  );
  assert.equal(typeof boundaryCalls[0].session.getDirectory, 'function');
  assert.equal(typeof boundaryCalls[0].session.move, 'function');
  assert.equal(await boundaryCalls[0].session.getDirectory('session-1'), boundDir);
  assert.deepEqual(getCalls.at(-1), { sessionID: 'session-1' });
});

test('createSliceGuard confirms awaiting_session_move when the session directory is the worktree', async (t) => {
  const fixture = await setupStartedSlice(t, { confirmMove: false });
  assert.equal(readSlice(fixture.paths, SLICE_ID).phase, 'awaiting_session_move');
  const pluginSession = createPluginSession({ initialDirectory: fixture.worktreePath });
  const guard = createSliceGuard({
    ctx: { session: pluginSession.api },
    deps: { mainRoot: fixture.repo, env: {}, stateHome: fixture.stateHome },
    logger: silentLogger,
  });

  await guard({ sessionID: 'session-1', messages: [] });

  const record = readSlice(fixture.paths, SLICE_ID);
  assert.equal(record.phase, 'active');
  assert.equal(record.pendingMove, null);
  assert.equal(fs.existsSync(fixture.worktreePath), true);
});

test('createSliceGuard rolls back awaiting_session_move when the session directory mismatches', async (t) => {
  const fixture = await setupStartedSlice(t, { confirmMove: false });
  assert.equal(readSlice(fixture.paths, SLICE_ID).phase, 'awaiting_session_move');
  const pluginSession = createPluginSession({ initialDirectory: fixture.repo });
  const guard = createSliceGuard({
    ctx: { session: pluginSession.api },
    deps: { mainRoot: fixture.repo, env: {}, stateHome: fixture.stateHome },
    logger: silentLogger,
  });

  await guard({ sessionID: 'session-1', messages: [] });

  assert.equal(readSlice(fixture.paths, SLICE_ID), null);
  assert.equal(fs.existsSync(fixture.worktreePath), false);
  assert.equal(branchExists(fixture.repo, `feat/${SLICE_ID}`), false);
  assert.equal(fs.existsSync(path.join(fixture.repo, ...fixture.specRel.split('/'))), true);
  assert.equal(fs.existsSync(path.join(fixture.repo, ...fixture.planRel.split('/'))), true);
  assert.equal(pluginSession.state.directory, fixture.repo);
});

test('createSliceGuard blocks active slices whose session directory mismatches without rolling back', async (t) => {
  const fixture = await setupStartedSlice(t, { confirmMove: true });
  assert.equal(readSlice(fixture.paths, SLICE_ID).phase, 'active');
  const pluginSession = createPluginSession({ initialDirectory: fixture.repo });
  const guard = createSliceGuard({
    ctx: { session: pluginSession.api },
    deps: { mainRoot: fixture.repo, env: {}, stateHome: fixture.stateHome },
    logger: silentLogger,
  });

  await assert.rejects(
    () => guard({ sessionID: 'session-1', messages: [] }),
    /worktree|resume|abort/i,
  );

  const record = readSlice(fixture.paths, SLICE_ID);
  assert.equal(record.phase, 'active');
  assert.equal(record.sessionId, 'session-1');
  assert.equal(record.pendingMove, null);
  assert.equal(fs.existsSync(fixture.worktreePath), true);
  assert.equal(branchExists(fixture.repo, `feat/${SLICE_ID}`), true);
  assert.equal(pluginSession.state.moveCalls.length, 0);
});

test('createSliceGuard lets close finish when closing_return_session is confirmed in main', async (t) => {
  const fixture = await setupStartedSlice(t, { confirmMove: true });
  writeFile(fixture.worktreePath, 'work.txt', 'work\n');
  runGit(fixture.worktreePath, ['add', '--', 'work.txt']);
  runGit(fixture.worktreePath, ['commit', '-m', 'task work']);
  const mergedBase = getHead(fixture.repo);

  const closeSession = createFakeSession({
    initialDirectory: fixture.worktreePath,
    onMove: () => {},
  });
  const closing = await closeSlice({
    mainRoot: fixture.repo,
    sliceId: SLICE_ID,
    session: closeSession,
    env: {},
    stateHome: fixture.stateHome,
  });
  assert.equal(closing.phase, 'closing_return_session');
  assert.ok(closing.pendingMove);
  assert.equal(fs.existsSync(fixture.worktreePath), true);
  assert.equal(getBranchTip(fixture.repo, `feat/${SLICE_ID}`) !== mergedBase, true);

  const pluginSession = createPluginSession({ initialDirectory: fixture.repo });
  const guard = createSliceGuard({
    ctx: { session: pluginSession.api },
    deps: { mainRoot: fixture.repo, env: {}, stateHome: fixture.stateHome },
    logger: silentLogger,
  });

  await guard({ sessionID: 'session-1', messages: [] });

  assert.equal(readSlice(fixture.paths, SLICE_ID), null);
  assert.equal(fs.existsSync(fixture.worktreePath), false);
  assert.equal(branchExists(fixture.repo, `feat/${SLICE_ID}`), false);
  assert.equal(getHead(fixture.repo) !== mergedBase, true);
});

test('createSliceGuard clears a pending resume only after worktree confirmation', async (t) => {
  const fixture = await setupStartedSlice(t, { confirmMove: true });
  const active = readSlice(fixture.paths, SLICE_ID);
  writeSlice(fixture.paths, SLICE_ID, {
    ...active,
    pendingMove: {
      sessionId: 'session-2',
      targetDirectory: fixture.worktreePath,
      reason: 'resume',
    },
  });
  const pluginSession = createPluginSession({ initialDirectory: fixture.repo });
  const guard = createSliceGuard({
    ctx: { session: pluginSession.api },
    deps: { mainRoot: fixture.repo, env: {}, stateHome: fixture.stateHome },
    logger: silentLogger,
  });

  await assert.rejects(
    () => guard({ sessionID: 'session-2', messages: [] }),
    /resume|worktree/i,
  );
  const stillPending = readSlice(fixture.paths, SLICE_ID);
  assert.equal(stillPending.phase, 'active');
  assert.equal(stillPending.sessionId, 'session-1');
  assert.deepEqual(stillPending.pendingMove, {
    sessionId: 'session-2',
    targetDirectory: fixture.worktreePath,
    reason: 'resume',
  });

  pluginSession.state.directory = fixture.worktreePath;
  await guard({ sessionID: 'session-2', messages: [] });
  const confirmed = readSlice(fixture.paths, SLICE_ID);
  assert.equal(confirmed.phase, 'active');
  assert.equal(confirmed.sessionId, 'session-2');
  assert.equal(confirmed.pendingMove, null);
});

test('createSliceGuard fails closed when a bound session directory cannot be read', async (t) => {
  const fixture = await setupStartedSlice(t, { confirmMove: true });
  const guard = createSliceGuard({
    ctx: { session: {} },
    deps: { mainRoot: fixture.repo, env: {}, stateHome: fixture.stateHome },
    logger: silentLogger,
  });

  await assert.rejects(
    () => guard({ sessionID: 'session-1', messages: [] }),
    /session|directory|blocked/i,
  );
  assert.equal(readSlice(fixture.paths, SLICE_ID).phase, 'active');
});

test('createSliceGuard resolves main root from session location before ctx.location.directory', async (t) => {
  const checkoutRoot = makeTempDir(t, 'sowa-plugin-guard-session-');
  fs.mkdirSync(path.join(checkoutRoot, '.git'), { recursive: true });
  const sessionDir = path.join(checkoutRoot, 'packages', 'app');
  fs.mkdirSync(sessionDir, { recursive: true });
  const fallbackDir = makeTempDir(t, 'sowa-plugin-guard-ctx-location-');
  const resolvedMain = makeTempDir(t, 'sowa-plugin-guard-main-');
  const getCalls = [];
  const resolverCalls = [];
  const boundCalls = [];
  const boundaryCalls = [];
  const guard = createSliceGuard({
    ctx: {
      location: { directory: fallbackDir },
      session: {
        async get(request) {
          getCalls.push(request);
          return {
            data: { id: request.sessionID, location: { directory: sessionDir } },
          };
        },
        async move() {},
      },
    },
    deps: {
      resolveMainRoot: async (candidate) => {
        resolverCalls.push(candidate);
        return resolvedMain;
      },
      isSessionBound: async ({ mainRoot, sessionId }) => {
        boundCalls.push({ mainRoot, sessionId });
        return true;
      },
      lifecycle: {
        handleSessionBoundary: async (options) => {
          boundaryCalls.push(options);
          return {};
        },
      },
    },
    logger: silentLogger,
  });

  await guard({ sessionID: 'session-1', messages: [] });

  assert.deepEqual(getCalls[0], { sessionID: 'session-1' });
  assert.deepEqual(resolverCalls, [path.resolve(checkoutRoot)]);
  assert.deepEqual(boundCalls, [
    { mainRoot: path.resolve(resolvedMain), sessionId: 'session-1' },
  ]);
  assert.equal(boundaryCalls.length, 1);
  assert.equal(boundaryCalls[0].mainRoot, path.resolve(resolvedMain));
  assert.equal(boundaryCalls[0].directory, path.resolve(sessionDir));
});

test('createSliceGuard falls back to ctx.location.directory when session lookup fails', async (t) => {
  const ctxDir = makeTempDir(t, 'sowa-plugin-guard-ctx-fallback-');
  const resolvedMain = makeTempDir(t, 'sowa-plugin-guard-ctx-main-');
  const resolverCalls = [];
  const boundCalls = [];
  let boundaryCalls = 0;
  const guard = createSliceGuard({
    ctx: {
      location: { directory: ctxDir },
      session: {
        async get() {
          throw new Error('session lookup failed');
        },
        async move() {},
      },
    },
    deps: {
      resolveMainRoot: async (candidate) => {
        resolverCalls.push(candidate);
        return resolvedMain;
      },
      isSessionBound: async ({ mainRoot }) => {
        boundCalls.push(mainRoot);
        return false;
      },
      lifecycle: {
        handleSessionBoundary: async () => {
          boundaryCalls += 1;
        },
      },
    },
    logger: silentLogger,
  });

  await guard({ sessionID: 'session-1', messages: [] });

  assert.deepEqual(resolverCalls, [path.resolve(ctxDir)]);
  assert.deepEqual(boundCalls, [path.resolve(resolvedMain)]);
  assert.equal(boundaryCalls, 0);
});

test('createSliceGuard falls back to event.location.directory when ctx.location is absent', async (t) => {
  const eventDir = makeTempDir(t, 'sowa-plugin-guard-event-fallback-');
  const resolvedMain = makeTempDir(t, 'sowa-plugin-guard-event-main-');
  const resolverCalls = [];
  const guard = createSliceGuard({
    ctx: {
      session: {
        async get() {
          throw new Error('session lookup failed');
        },
        async move() {},
      },
    },
    deps: {
      resolveMainRoot: async (candidate) => {
        resolverCalls.push(candidate);
        return resolvedMain;
      },
      isSessionBound: async () => false,
    },
    logger: silentLogger,
  });

  await guard({
    sessionID: 'session-1',
    location: { directory: eventDir },
    messages: [],
  });

  assert.deepEqual(resolverCalls, [path.resolve(eventDir)]);
});

test('createSliceGuard resolves deps.cwd before session location', async (t) => {
  const cwdDir = makeTempDir(t, 'sowa-plugin-guard-cwd-');
  const sessionDir = makeTempDir(t, 'sowa-plugin-guard-cwd-session-');
  const resolvedMain = makeTempDir(t, 'sowa-plugin-guard-cwd-main-');
  let sessionGets = 0;
  const resolverCalls = [];
  const guard = createSliceGuard({
    ctx: {
      session: {
        async get(request) {
          sessionGets += 1;
          return {
            data: { id: request.sessionID, location: { directory: sessionDir } },
          };
        },
        async move() {},
      },
    },
    deps: {
      cwd: cwdDir,
      resolveMainRoot: async (candidate) => {
        resolverCalls.push(candidate);
        return resolvedMain;
      },
      isSessionBound: async () => false,
    },
    logger: silentLogger,
  });

  await guard({ sessionID: 'session-1', messages: [] });

  assert.deepEqual(resolverCalls, [cwdDir]);
  assert.equal(sessionGets, 0);
});

test('createSliceGuard swallows resolver errors and tries the next candidate root', async (t) => {
  const projectDir = makeTempDir(t, 'sowa-plugin-guard-project-');
  const fallbackDir = makeTempDir(t, 'sowa-plugin-guard-fallback-');
  const resolvedMain = makeTempDir(t, 'sowa-plugin-guard-resolved-');
  const resolverCalls = [];
  const boundCalls = [];
  const guard = createSliceGuard({
    ctx: {
      location: { directory: fallbackDir },
      session: {
        async get() {
          throw new Error('session lookup failed');
        },
        async move() {},
      },
    },
    deps: {
      projectRoot: projectDir,
      resolveMainRoot: async (candidate) => {
        resolverCalls.push(candidate);
        if (candidate === projectDir) {
          throw new Error('injected resolver exploded');
        }
        return resolvedMain;
      },
      isSessionBound: async ({ mainRoot }) => {
        boundCalls.push(mainRoot);
        return false;
      },
    },
    logger: silentLogger,
  });

  await guard({ sessionID: 'session-1', messages: [] });

  assert.deepEqual(resolverCalls, [projectDir, path.resolve(fallbackDir)]);
  assert.deepEqual(boundCalls, [path.resolve(resolvedMain)]);
});

test('createSliceGuard returns silently when no root candidate resolves', async (t) => {
  const ctxDir = makeTempDir(t, 'sowa-plugin-guard-unresolved-');
  let resolverCalls = 0;
  let boundCalls = 0;
  let boundaryCalls = 0;
  const guard = createSliceGuard({
    ctx: {
      location: { directory: ctxDir },
      session: {
        async get() {
          throw new Error('session lookup failed');
        },
        async move() {},
      },
    },
    deps: {
      resolveMainRoot: async () => {
        resolverCalls += 1;
        return null;
      },
      isSessionBound: async () => {
        boundCalls += 1;
        return true;
      },
      lifecycle: {
        handleSessionBoundary: async () => {
          boundaryCalls += 1;
        },
      },
    },
    logger: silentLogger,
  });

  await guard({ sessionID: 'session-1', messages: [] });

  assert.equal(resolverCalls, 1);
  assert.equal(boundCalls, 0);
  assert.equal(boundaryCalls, 0);
});

test('createSliceGuard does not fall back to process.cwd() when no root candidates exist', async (t) => {
  const resolvedMain = makeTempDir(t, 'sowa-plugin-guard-no-cwd-main-');
  let resolverCalls = 0;
  let boundCalls = 0;
  let boundaryCalls = 0;
  const guard = createSliceGuard({
    ctx: {
      session: {
        async get() {
          throw new Error('session lookup failed');
        },
        async move() {},
      },
    },
    deps: {
      resolveMainRoot: async () => {
        resolverCalls += 1;
        return resolvedMain;
      },
      isSessionBound: async () => {
        boundCalls += 1;
        return true;
      },
      lifecycle: {
        handleSessionBoundary: async () => {
          boundaryCalls += 1;
        },
      },
    },
    logger: silentLogger,
  });

  await guard({ sessionID: 'session-1', messages: [] });

  assert.equal(resolverCalls, 0);
  assert.equal(boundCalls, 0);
  assert.equal(boundaryCalls, 0);
});

test('createSliceGuard ignores V1 worktree, directory, and event directory fields', async (t) => {
  const v1Dir = makeTempDir(t, 'sowa-plugin-guard-v1-');
  const resolvedMain = makeTempDir(t, 'sowa-plugin-guard-v1-main-');
  const resolverCalls = [];
  let boundCalls = 0;
  let boundaryCalls = 0;
  const guard = createSliceGuard({
    ctx: {
      worktree: v1Dir,
      directory: v1Dir,
      session: {
        async get() {
          throw new Error('session lookup failed');
        },
        async move() {},
      },
    },
    deps: {
      resolveMainRoot: async (candidate) => {
        resolverCalls.push(candidate);
        return resolvedMain;
      },
      isSessionBound: async () => {
        boundCalls += 1;
        return true;
      },
      lifecycle: {
        handleSessionBoundary: async () => {
          boundaryCalls += 1;
        },
      },
    },
    logger: silentLogger,
  });

  await guard({
    sessionID: 'session-1',
    directory: v1Dir,
    worktree: v1Dir,
    messages: [],
  });

  assert.deepEqual(resolverCalls, []);
  assert.equal(boundCalls, 0);
  assert.equal(boundaryCalls, 0);
});

test('createSliceGuard fails closed when a bound session directory is unreadable after a fallback root', async (t) => {
  const ctxDir = makeTempDir(t, 'sowa-plugin-guard-bound-ctx-');
  const resolvedMain = makeTempDir(t, 'sowa-plugin-guard-bound-main-');
  let boundaryCalls = 0;
  const guard = createSliceGuard({
    ctx: {
      location: { directory: ctxDir },
      session: {
        async get() {
          throw new Error('session lookup failed');
        },
        async move() {},
      },
    },
    deps: {
      resolveMainRoot: async () => resolvedMain,
      isSessionBound: async () => true,
      lifecycle: {
        handleSessionBoundary: async () => {
          boundaryCalls += 1;
        },
      },
    },
    logger: silentLogger,
  });

  await assert.rejects(
    () => guard({ sessionID: 'session-1', messages: [] }),
    /guard blocked|directory/i,
  );
  assert.equal(boundaryCalls, 0);
});

const createSetupContext = ({ toolTransform, sessionGet } = {}) => {
  const agents = [];
  const tools = [];
  const hooks = new Map();
  const ctx = {
    agent: {
      transform: async (fn) => {
        fn({ add: (agent) => agents.push(agent.id) });
      },
    },
    session: {
      hook: async (name, fn) => {
        if (!hooks.has(name)) hooks.set(name, []);
        hooks.get(name).push(fn);
      },
      get:
        sessionGet ??
        (async ({ sessionID }) => ({
          id: sessionID,
          location: { directory: path.resolve(os.tmpdir()) },
        })),
    },
  };
  if (toolTransform !== null) {
    ctx.tool = {
      transform:
        toolTransform ??
        (async (fn) => {
          fn({ add: (def) => tools.push(def.name) });
        }),
    };
  }
  return { ctx, agents, tools, hooks };
};

test('setup registers slice tools and guard hooks alongside agents and bootstrap', async () => {
  const { ctx, agents, tools, hooks } = createSetupContext();
  const { logger, errors } = errorLogger();
  await setup(ctx, {
    logger,
    useChildCache: false,
    deps: { mainRoot: path.resolve(os.tmpdir(), 'sowa-plugin-setup-main') },
  });
  assert.equal(agents.length, 6);
  assert.deepEqual(tools, [...TOOL_NAMES, 'sowa_compact']);
  assert.deepEqual([...hooks.keys()], [...SESSION_HOOK_NAMES, 'prompt']);
  for (const fns of hooks.values()) {
    assert.equal(fns.length, 1);
    assert.equal(typeof fns[0], 'function');
  }
  assert.equal(errors.length, 0);
});

test('setup isolates tool registration failures but still registers agents and hooks', async () => {
  const { ctx, agents, hooks } = createSetupContext({
    toolTransform: async () => {
      throw new Error('tool transform exploded');
    },
  });
  const { logger, errors } = errorLogger();
  await setup(ctx, { logger, useChildCache: false });
  assert.equal(agents.length, 6);
  assert.deepEqual([...hooks.keys()], [...SESSION_HOOK_NAMES, 'prompt']);
  assert.ok(
    errors.some((args) => String(args[0]).includes('slice tool registration failed')),
  );
});

test('sowa_slice_resume regenerates derived compose through real lifecycle and confirms session move', async (t) => {
  const fixture = await setupDerivedSliceFixture(t, {
    onFailed: 'volumes',
    withSession: true,
  });
  const expectedContent = fs.readFileSync(fixture.derivedPath, 'utf8');
  await abortSlice({
    mainRoot: fixture.repo,
    sliceId: fixture.sliceId,
    sessionId: 'session-1',
    session: fixture.session,
    deps: fixture.deps,
  });
  assert.equal(fixture.readSandboxRecord(), null);
  assert.equal(fixture.session.state.directory, path.resolve(fixture.repo));
  fs.rmSync(fixture.derivedPath, { force: true });
  removeLocalExclude(fixture.repo, fixture.derivedRel);

  const definitions = new Map();
  const ctx = {
    tool: {
      transform: async (fn) => {
        fn({ add: (definition) => definitions.set(definition.name, definition) });
      },
    },
  };
  await registerSliceTools(ctx, {
    logger: silentLogger,
    deps: {
      mainRoot: fixture.repo,
      env: fixture.env,
      stateHome: fixture.stateHome,
      lifecycleDeps: fixture.deps,
      sessionController: fixture.session,
    },
  });

  const callsBefore = fixture.sandboxCalls.length;
  const content = readToolContent(
    await definitions
      .get('sowa_slice_resume')
      .execute({ sliceId: fixture.sliceId }, { sessionID: 'session-1' }),
  );

  assert.match(content, /phase active/);
  const activeRecord = fixture.readSliceRecord();
  assert.equal(activeRecord.phase, 'active');
  assert.equal(activeRecord.sessionId, 'session-1');
  assert.equal(activeRecord.pendingMove, null);
  assert.equal(fixture.session.state.directory, fixture.worktreePath);
  assert.equal(
    fixture.session.calls.some(
      (call) =>
        call.op === 'move' &&
        call.sessionId === 'session-1' &&
        call.directory === fixture.worktreePath,
    ),
    true,
  );
  assert.equal(fs.readFileSync(fixture.derivedPath, 'utf8'), expectedContent);
  const excludeText = fixture.readExcludeText();
  assert.match(excludeText, /# >>> sowa derived compose >>>/);
  assert.ok(excludeText.includes(`/${fixture.derivedRel}`));
  assert.deepEqual(getDirty(fixture.worktreePath), []);
  const starts = fixture.sandboxCalls
    .slice(callsBefore)
    .filter((call) => call.name === 'startSandbox');
  assert.equal(starts.length, 1);
  assert.equal(starts[0].args.sandboxRecord.derivedComposeFile, fixture.derivedRel);
  assert.equal(fixture.readSandboxRecord().derivedComposeFile, fixture.derivedRel);
});

test('sowa_slice_close runs real lifecycle with derived compose and confirms session return', async (t) => {
  const fixture = await setupDerivedSliceFixture(t, {
    onVerifiedClosed: 'volumes',
    withSession: true,
  });
  const expectedContent = fs.readFileSync(fixture.derivedPath, 'utf8');
  fs.rmSync(fixture.derivedPath, { force: true });
  let stopSawContent = null;
  const deps = {
    ...fixture.deps,
    sandbox: {
      ...fixture.deps.sandbox,
      stopSandbox: (args) => {
        stopSawContent = fs.existsSync(fixture.derivedPath)
          ? fs.readFileSync(fixture.derivedPath, 'utf8')
          : null;
        return fixture.deps.sandbox.stopSandbox(args);
      },
    },
  };

  const definitions = new Map();
  const ctx = {
    tool: {
      transform: async (fn) => {
        fn({ add: (definition) => definitions.set(definition.name, definition) });
      },
    },
  };
  await registerSliceTools(ctx, {
    logger: silentLogger,
    deps: {
      mainRoot: fixture.repo,
      env: fixture.env,
      stateHome: fixture.stateHome,
      lifecycleDeps: deps,
      sessionController: fixture.session,
    },
  });

  const content = readToolContent(
    await definitions
      .get('sowa_slice_close')
      .execute({ sliceId: fixture.sliceId }, { sessionID: 'session-1' }),
  );

  assert.match(content, /closed|removed/);
  assert.equal(stopSawContent, expectedContent);
  assert.equal(getHead(fixture.repo), fixture.sliceTip);
  assert.equal(fixture.readSliceRecord(), null);
  assert.equal(fixture.readSandboxRecord(), null);
  assert.equal(fixture.exists(fixture.worktreePath), false);
  assert.equal(fixture.exists(fixture.derivedPath), false);
  assert.deepEqual(getDirty(fixture.repo), []);
  const excludeText = fixture.readExcludeText();
  assert.equal(excludeText.includes(fixture.derivedRel), false);
  assert.equal(excludeText.includes('# >>> sowa derived compose >>>'), false);
  assert.equal(fixture.session.state.directory, path.resolve(fixture.repo));
  assert.equal(
    fixture.session.calls.some(
      (call) =>
        call.op === 'move' &&
        call.sessionId === 'session-1' &&
        call.directory === path.resolve(fixture.repo),
    ),
    true,
  );
});

test('sowa_slice_discard and sowa_slice_recover run real lifecycle with derived compose cleanup', async (t) => {
  const registerTools = async (fixture, lifecycleDeps) => {
    const definitions = new Map();
    const ctx = {
      tool: {
        transform: async (fn) => {
          fn({ add: (definition) => definitions.set(definition.name, definition) });
        },
      },
    };
    await registerSliceTools(ctx, {
      logger: silentLogger,
      deps: {
        mainRoot: fixture.repo,
        env: fixture.env,
        stateHome: fixture.stateHome,
        lifecycleDeps,
        sessionController: fixture.session,
      },
    });
    return definitions;
  };

  const discardFixture = await setupDerivedSliceFixture(t, { withSession: true });
  const expectedContent = fs.readFileSync(discardFixture.derivedPath, 'utf8');
  fs.rmSync(discardFixture.derivedPath, { force: true });
  let stopSawContent = null;
  const discardDeps = {
    ...discardFixture.deps,
    sandbox: {
      ...discardFixture.deps.sandbox,
      stopSandbox: (args) => {
        stopSawContent = fs.existsSync(discardFixture.derivedPath)
          ? fs.readFileSync(discardFixture.derivedPath, 'utf8')
          : null;
        return discardFixture.deps.sandbox.stopSandbox(args);
      },
    },
  };
  const discardDefinitions = await registerTools(discardFixture, discardDeps);
  const discardContent = readToolContent(
    await discardDefinitions
      .get('sowa_slice_discard')
      .execute({ sliceId: discardFixture.sliceId, force: true }, { sessionID: 'session-1' }),
  );

  assert.match(discardContent, /discarded|removed/i);
  assert.equal(stopSawContent, expectedContent);
  assert.equal(discardFixture.exists(discardFixture.worktreePath), false);
  assert.equal(discardFixture.exists(discardFixture.derivedPath), false);
  assert.equal(discardFixture.readSliceRecord(), null);
  assert.equal(discardFixture.readSandboxRecord(), null);
  assert.equal(discardFixture.session.state.directory, path.resolve(discardFixture.repo));
  const discardExcludeText = discardFixture.readExcludeText();
  assert.equal(discardExcludeText.includes(discardFixture.derivedRel), false);
  assert.equal(discardExcludeText.includes('# >>> sowa derived compose >>>'), false);

  const recoverFixture = await setupDerivedSliceFixture(t, { withSession: true });
  let cleanupAttempts = 0;
  const failingDeps = {
    ...recoverFixture.deps,
    git: {
      removeLocalExclude: (root, derivedRel) => {
        cleanupAttempts += 1;
        if (cleanupAttempts === 1) throw new Error('exclude removal failed');
        return removeLocalExclude(root, derivedRel);
      },
    },
  };
  await assert.rejects(
    () =>
      discardSlice({
        mainRoot: recoverFixture.repo,
        sliceId: SLICE_ID,
        sessionId: 'session-1',
        session: recoverFixture.session,
        deps: failingDeps,
      }),
    /exclude removal failed|discard/i,
  );
  const failedRecord = recoverFixture.readSliceRecord();
  assert.ok(failedRecord);
  assert.equal(failedRecord.phase, 'discarding');
  assert.equal(failedRecord.cleanup?.discard?.worktreeRemoved, true);
  assert.notEqual(failedRecord.cleanup?.discard?.derivedComposeCleaned, true);
  assert.equal(recoverFixture.session.state.directory, path.resolve(recoverFixture.repo));

  const recoverDefinitions = await registerTools(recoverFixture, recoverFixture.deps);
  const recoverContent = readToolContent(
    await recoverDefinitions
      .get('sowa_slice_recover')
      .execute({ sliceId: SLICE_ID }, { sessionID: 'session-1' }),
  );

  assert.match(recoverContent, /recovered|removed/i);
  assert.equal(recoverFixture.exists(recoverFixture.worktreePath), false);
  assert.equal(recoverFixture.exists(recoverFixture.derivedPath), false);
  assert.equal(recoverFixture.readSliceRecord(), null);
  assert.equal(recoverFixture.readSandboxRecord(), null);
  assert.equal(
    fs.existsSync(recoverFixture.statePaths.docsBackupDir(SLICE_ID)),
    false,
  );
  const recoverExcludeText = recoverFixture.readExcludeText();
  assert.equal(recoverExcludeText.includes(recoverFixture.derivedRel), false);
  assert.equal(recoverExcludeText.includes('# >>> sowa derived compose >>>'), false);
  assert.equal(
    recoverFixture.writeSnapshots.some(
      (record) => record.cleanup?.discard?.derivedComposeCleaned === true,
    ),
    true,
  );
});

test('sowa_slice_abort runs real lifecycle with derived compose and preserves derived/exclude', async (t) => {
  const fixture = await setupDerivedSliceFixture(t, {
    onFailed: 'volumes',
    withSession: true,
  });
  const expectedContent = fs.readFileSync(fixture.derivedPath, 'utf8');
  fs.rmSync(fixture.derivedPath, { force: true });
  removeLocalExclude(fixture.repo, fixture.derivedRel);

  const definitions = new Map();
  const ctx = {
    tool: {
      transform: async (fn) => {
        fn({ add: (definition) => definitions.set(definition.name, definition) });
      },
    },
  };
  await registerSliceTools(ctx, {
    logger: silentLogger,
    deps: {
      mainRoot: fixture.repo,
      env: fixture.env,
      stateHome: fixture.stateHome,
      lifecycleDeps: fixture.deps,
      sessionController: fixture.session,
    },
  });

  const callsBefore = fixture.sandboxCalls.length;
  const content = readToolContent(
    await definitions
      .get('sowa_slice_abort')
      .execute({ sliceId: fixture.sliceId }, { sessionID: 'session-1' }),
  );

  assert.match(content, /aborted/);
  const abortedRecord = fixture.readSliceRecord();
  assert.ok(abortedRecord);
  assert.equal(abortedRecord.phase, 'aborted');
  assert.equal(abortedRecord.sessionId, null);
  assert.equal(abortedRecord.pendingMove, null);
  assert.equal(abortedRecord.cleanup?.abort?.cleanupComplete, true);
  assert.equal(fixture.session.state.directory, path.resolve(fixture.repo));
  assert.equal(fs.readFileSync(fixture.derivedPath, 'utf8'), expectedContent);
  const excludeText = fixture.readExcludeText();
  assert.match(excludeText, /# >>> sowa derived compose >>>/);
  assert.ok(excludeText.includes(`/${fixture.derivedRel}`));
  assert.deepEqual(getDirty(fixture.worktreePath), []);
  assert.equal(fixture.exists(fixture.worktreePath), true);
  assert.equal(fixture.readSandboxRecord(), null);
  assert.deepEqual(fixture.readAllocations().allocations, {});
  const stops = fixture.sandboxCalls
    .slice(callsBefore)
    .filter((call) => call.name === 'stopSandbox');
  assert.equal(stops.length, 1);
  assert.equal(stops[0].args.mode, 'volumes');
  assert.equal(stops[0].args.sandboxRecord.derivedComposeFile, fixture.derivedRel);
});

test('setup still works when ctx.tool.transform is unavailable and warns', async () => {
  const { ctx, agents, hooks } = createSetupContext({ toolTransform: null });
  const { logger, warns } = errorLogger();
  await setup(ctx, { logger, useChildCache: false });
  assert.equal(agents.length, 6);
  assert.deepEqual([...hooks.keys()], [...SESSION_HOOK_NAMES, 'prompt']);
  assert.ok(warns.some((args) => String(args[0]).includes('tool.transform')));
});

test('setup composed session hook propagates guard blocking errors', async (t) => {
  const hookDir = makeTempDir(t, 'sowa-plugin-setup-hook-');
  const { ctx, hooks } = createSetupContext({
    sessionGet: async ({ sessionID }) => ({
      data: { id: sessionID, location: { directory: hookDir } },
    }),
  });
  const { logger } = errorLogger();
  await setup(ctx, {
    logger,
    useChildCache: false,
    deps: {
      mainRoot: path.resolve(os.tmpdir(), 'sowa-plugin-setup-guard-main'),
      isSessionBound: async () => true,
      lifecycle: {
        handleSessionBoundary: async () => ({ blocked: 'slice guard blocked event' }),
      },
    },
  });
  const hook = hooks.get('context')[0];
  await assert.rejects(
    () => hook({ sessionID: 'session-1', messages: [{ role: 'user', content: [] }] }),
    /slice guard blocked event/,
  );
});
