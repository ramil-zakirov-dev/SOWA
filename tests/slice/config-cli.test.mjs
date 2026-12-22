import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runCli } from '../../scripts/slice.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const README_PATH = path.join(REPO_ROOT, 'README.md');

const makeTempDir = (t, prefix = 'sowa-config-cli-') => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() =>
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  );
  return dir;
};

const writeConfig = (root, config) => {
  const dir = path.join(root, '.sowa');
  fs.mkdirSync(dir, { recursive: true });
  const configPath = path.join(dir, 'config.json');
  const text = typeof config === 'string' ? config : `${JSON.stringify(config, null, 2)}\n`;
  fs.writeFileSync(configPath, text, 'utf8');
  return configPath;
};

const captureCli = async (argv, options = {}) => {
  const out = [];
  const err = [];
  const code = await runCli(argv, {
    ...options,
    stdout: (text) => out.push(String(text)),
    stderr: (text) => err.push(String(text)),
  });
  return { code, stdout: out.join(''), stderr: err.join('') };
};

const runGit = (cwd, args) => {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${result.status}): ${result.stderr}`);
  }
  return result;
};

const snapshotTree = (root) => {
  const entries = [];
  const walk = (dir) => {
    const children = fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of children) {
      const fullPath = path.join(dir, entry.name);
      const relPath = path.relative(root, fullPath).split(path.sep).join('/');
      if (entry.isDirectory()) {
        entries.push({ path: relPath, type: 'dir' });
        walk(fullPath);
      } else {
        entries.push({
          path: relPath,
          type: 'file',
          content: fs.readFileSync(fullPath).toString('base64'),
        });
      }
    }
  };
  walk(root);
  return entries;
};

test('config validate exits 0 for a valid config and prints the resolved path', async (t) => {
  const root = makeTempDir(t);
  const configPath = writeConfig(root, {
    worktree: { enabled: true, copy: ['.env'] },
    sandbox: {
      enabled: true,
      runtime: 'wsl-podman',
      wsl_distro: 'Ubuntu-22.04',
      compose_file: 'docker-compose.yml',
      health_service: 'postgres',
      health_timeout: 30,
      env: { DSN: 'postgres://app:${DB_PASS}@{ip}:5432/{project}' },
      pre_start: 'make build',
      allow_mutable_images: false,
      teardown: { on_verified_closed: 'containers', on_failed: 'none' },
    },
    compaction: { mode: 'auto', method: 'host' },
    execution: { auto_start: true },
  });

  const result = await captureCli(['config', 'validate'], {
    cwd: root,
    env: { DB_PASS: 'secret' },
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /SOWA configuration is valid:/);
  assert.ok(result.stdout.includes(configPath), result.stdout);
});

test('config validate exits 1 when the config file is missing', async (t) => {
  const root = makeTempDir(t);
  const configPath = path.join(root, '.sowa', 'config.json');
  const result = await captureCli(['config', 'validate'], { cwd: root, env: {} });
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /No SOWA configuration file found at/);
  assert.ok(result.stderr.includes(configPath), result.stderr);
});

test('config validate exits 1 with parse and validation messages', async (t) => {
  const cases = [
    {
      name: 'invalid JSON',
      raw: '{"worktree": ',
      pattern: /Invalid JSON in configuration file/,
    },
    {
      name: 'unknown key',
      config: { worktree: { enabled: true }, mystery: true },
      pattern: /Unknown configuration key "mystery"/,
    },
    {
      name: 'wrong type',
      config: { worktree: { enabled: 'yes' } },
      pattern: /Configuration field "worktree\.enabled" must be a boolean/,
    },
    {
      name: 'sandbox enabled without worktree enabled',
      config: { sandbox: { enabled: true } },
      pattern: /Configuration field "sandbox\.enabled" requires "worktree\.enabled": true/,
    },
    {
      name: 'auto_start without auto compaction',
      config: { execution: { auto_start: true } },
      pattern: /Configuration field "execution\.auto_start" requires "compaction\.mode": "auto"/,
    },
    {
      name: 'sandbox.pre_start newline',
      config: {
        worktree: { enabled: true },
        sandbox: { enabled: true, pre_start: 'make\nbuild' },
      },
      pattern: /sandbox\.pre_start/,
    },
    {
      name: 'sandbox.allow_mutable_images string',
      config: {
        worktree: { enabled: true },
        sandbox: { enabled: true, allow_mutable_images: 'true' },
      },
      pattern: /sandbox\.allow_mutable_images/,
    },
  ];

  for (const entry of cases) {
    const root = makeTempDir(t);
    writeConfig(root, entry.raw ?? entry.config);
    const result = await captureCli(['config', 'validate'], { cwd: root, env: {} });
    assert.equal(result.code, 1, `${entry.name}: ${result.stderr}`);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, entry.pattern);
    assert.doesNotMatch(result.stderr, /Usage:/);
  }
});

test('config validate checks sandbox ${VAR} availability only when sandbox is enabled', async (t) => {
  const template = 'postgres://${DB_PASS}@{ip}:5432/{project}';
  const enabledRoot = makeTempDir(t);
  writeConfig(enabledRoot, {
    worktree: { enabled: true },
    sandbox: { enabled: true, env: { DSN: template } },
  });

  const missing = await captureCli(['config', 'validate'], { cwd: enabledRoot, env: {} });
  assert.equal(missing.code, 1);
  assert.equal(missing.stdout, '');
  assert.match(missing.stderr, /DB_PASS/);

  const present = await captureCli(['config', 'validate'], {
    cwd: enabledRoot,
    env: { DB_PASS: 'secret' },
  });
  assert.equal(present.code, 0, present.stderr);
  assert.equal(present.stderr, '');
  assert.match(present.stdout, /SOWA configuration is valid:/);

  const disabledRoot = makeTempDir(t);
  writeConfig(disabledRoot, {
    worktree: { enabled: true },
    sandbox: { enabled: false, env: { DSN: template } },
  });
  const disabled = await captureCli(['config', 'validate'], { cwd: disabledRoot, env: {} });
  assert.equal(disabled.code, 0, disabled.stderr);
  assert.equal(disabled.stderr, '');
  assert.match(disabled.stdout, /SOWA configuration is valid:/);
});

test('config validate accepts an enabled sandbox without a compose file', async (t) => {
  const root = makeTempDir(t);
  writeConfig(root, {
    worktree: { enabled: true },
    sandbox: {
      enabled: true,
      env: { DSN: 'postgres://app:${DB_PASS}@{ip}:5432/{project}' },
    },
  });
  assert.equal(fs.existsSync(path.join(root, 'docker-compose.yml')), false);

  const result = await captureCli(['config', 'validate'], {
    cwd: root,
    env: { DB_PASS: 'secret' },
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /SOWA configuration is valid:/);
});

test('config validate resolves the project root from a nested directory', async (t) => {
  const repo = makeTempDir(t, 'sowa-config-cli-git-');
  runGit(repo, ['init', '-b', 'main']);
  const repoConfigPath = writeConfig(repo, { worktree: { enabled: true } });
  const repoNested = path.join(repo, 'packages', 'app');
  fs.mkdirSync(repoNested, { recursive: true });

  const fromRepoNested = await captureCli(['config', 'validate'], {
    cwd: repoNested,
    env: {},
  });
  assert.equal(fromRepoNested.code, 0, fromRepoNested.stderr);
  assert.equal(fromRepoNested.stderr, '');
  assert.ok(fromRepoNested.stdout.includes(repoConfigPath), fromRepoNested.stdout);

  const tree = makeTempDir(t, 'sowa-config-cli-tree-');
  const treeConfigPath = writeConfig(tree, { worktree: { enabled: true } });
  const treeNested = path.join(tree, 'a', 'b');
  fs.mkdirSync(treeNested, { recursive: true });

  const fromTreeNested = await captureCli(['config', 'validate'], {
    cwd: treeNested,
    env: {},
  });
  assert.equal(fromTreeNested.code, 0, fromTreeNested.stderr);
  assert.equal(fromTreeNested.stderr, '');
  assert.ok(fromTreeNested.stdout.includes(treeConfigPath), fromTreeNested.stdout);

  const bare = makeTempDir(t, 'sowa-config-cli-bare-');
  const bareNested = path.join(bare, 'nested');
  fs.mkdirSync(bareNested, { recursive: true });
  const missing = await captureCli(['config', 'validate'], { cwd: bareNested, env: {} });
  assert.equal(missing.code, 1);
  assert.equal(missing.stdout, '');
  assert.match(missing.stderr, /No SOWA configuration file found at/);
  assert.ok(
    missing.stderr.includes(path.join(bareNested, '.sowa', 'config.json')),
    missing.stderr,
  );
});

test('config validate usage errors exit 2 with the usage line', async () => {
  const cases = [
    {
      argv: ['config', 'validate', '--json'],
      pattern: /Unknown option "--json"/,
    },
    {
      argv: ['config', 'validate', 'extra'],
      pattern: /Unexpected argument "extra"/,
    },
    {
      argv: ['config'],
      pattern: /Missing config action/,
    },
    {
      argv: ['config', 'show'],
      pattern: /Unknown config action "show"/,
    },
  ];

  for (const { argv, pattern } of cases) {
    const result = await captureCli(argv, { cwd: os.tmpdir(), env: {} });
    assert.equal(result.code, 2, `${JSON.stringify(argv)}: ${result.stderr}`);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, pattern);
    assert.match(result.stderr, /Usage:/);
    assert.ok(
      result.stderr.includes('node scripts/slice.mjs config validate'),
      result.stderr,
    );
  }
});

test('config validate is read-only on failure and success', async (t) => {
  const missingRoot = makeTempDir(t);
  fs.writeFileSync(path.join(missingRoot, 'keep.txt'), 'unchanged\n', 'utf8');
  const missingBefore = snapshotTree(missingRoot);
  const missing = await captureCli(['config', 'validate'], { cwd: missingRoot, env: {} });
  assert.equal(missing.code, 1);
  assert.deepEqual(snapshotTree(missingRoot), missingBefore);
  assert.equal(fs.existsSync(path.join(missingRoot, '.sowa')), false);

  const validRoot = makeTempDir(t);
  const configPath = writeConfig(validRoot, {
    worktree: { enabled: true },
    sandbox: {
      enabled: true,
      env: { DSN: 'postgres://${DB_PASS}@{ip}:5432/{project}' },
    },
  });
  const bytesBefore = fs.readFileSync(configPath);
  const validBefore = snapshotTree(validRoot);
  const valid = await captureCli(['config', 'validate'], {
    cwd: validRoot,
    env: { DB_PASS: 'secret' },
  });
  assert.equal(valid.code, 0, valid.stderr);
  assert.deepEqual(fs.readFileSync(configPath), bytesBefore);
  assert.deepEqual(snapshotTree(validRoot), validBefore);
});

test('README documents the config validate command', () => {
  const readme = fs.readFileSync(README_PATH, 'utf8');
  assert.ok(readme.includes('config validate'), 'README must mention config validate');
  assert.ok(
    readme.includes('node scripts/slice.mjs config validate'),
    'README must document the config validate invocation',
  );
});
