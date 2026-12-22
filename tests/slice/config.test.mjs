import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SliceError } from '../../scripts/slice/errors.mjs';
import {
  canonicalSliceId,
  composeProjectName,
  loadConfig,
  renderEnv,
  repoHash,
  validateConfigObject,
} from '../../scripts/slice/config.mjs';

const makeTempRoot = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sowa-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const writeConfig = (root, rawText) => {
  const dir = path.join(root, '.sowa');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.json'), rawText, 'utf8');
};

const assertSliceError = (fn, pattern) => {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof SliceError);
    assert.equal(err.name, 'SliceError');
    assert.equal(typeof err.code, 'string');
    if (pattern) assert.match(err.message, pattern);
    return true;
  });
};

test('loadConfig returns disabled defaults when config file is missing', (t) => {
  const root = makeTempRoot(t);
  const config = loadConfig(root);
  assert.equal(config.filePresent, false);
  assert.deepEqual(config.worktree, { enabled: false, copy: [] });
  assert.deepEqual(config.sandbox, {
    enabled: false,
    runtime: 'wsl-podman',
    wslDistro: null,
    composeFile: 'docker-compose.yml',
    healthService: null,
    healthTimeout: 60,
    env: {},
    teardown: { onVerifiedClosed: 'volumes', onFailed: 'containers' },
    preStart: null,
    allowMutableImages: false,
  });
});

test('loadConfig reads and normalizes .sowa/config.json', (t) => {
  const root = makeTempRoot(t);
  writeConfig(
    root,
    JSON.stringify({
      worktree: { enabled: true, copy: ['.env', 'config/local.json'] },
      sandbox: {
        enabled: true,
        runtime: 'wsl-podman',
        wsl_distro: 'Ubuntu-22.04',
        compose_file: 'deploy/compose.yml',
        health_service: 'postgres',
        health_timeout: 30,
        env: {
          pg_dsn: 'postgresql://user:pass@{ip}:5432/db?project={project}',
          tagged: '${TAG}-{ip}',
        },
        pre_start: ' make build ',
        allow_mutable_images: true,
        teardown: { on_verified_closed: 'containers', on_failed: 'none' },
      },
    }),
  );

  const config = loadConfig(root, { env: { TAG: 'local' } });
  assert.equal(config.filePresent, true);
  assert.equal(config.sandbox.preStart, ' make build ');
  assert.equal(config.sandbox.allowMutableImages, true);
  assert.deepEqual(config.worktree, {
    enabled: true,
    copy: ['.env', 'config/local.json'],
  });
  assert.deepEqual(config.sandbox, {
    enabled: true,
    runtime: 'wsl-podman',
    wslDistro: 'Ubuntu-22.04',
    composeFile: 'deploy/compose.yml',
    healthService: 'postgres',
    healthTimeout: 30,
    env: {
      pg_dsn: 'postgresql://user:pass@{ip}:5432/db?project={project}',
      tagged: '${TAG}-{ip}',
    },
    teardown: { onVerifiedClosed: 'containers', onFailed: 'none' },
    preStart: ' make build ',
    allowMutableImages: true,
  });
});

test('loadConfig keeps preStart and allowMutableImages at defaults when omitted', (t) => {
  const root = makeTempRoot(t);
  writeConfig(
    root,
    '{ "worktree": { "enabled": true }, "sandbox": { "enabled": true } }',
  );

  const config = loadConfig(root);
  assert.equal(config.filePresent, true);
  assert.equal(config.sandbox.enabled, true);
  assert.equal(config.sandbox.preStart, null);
  assert.equal(config.sandbox.allowMutableImages, false);
});

test('validateConfigObject applies defaults and normalizes fields', () => {
  const config = validateConfigObject({});
  assert.deepEqual(config, {
    worktree: { enabled: false, copy: [] },
    sandbox: {
      enabled: false,
      runtime: 'wsl-podman',
      wslDistro: null,
      composeFile: 'docker-compose.yml',
      healthService: null,
      healthTimeout: 60,
      env: {},
      teardown: { onVerifiedClosed: 'volumes', onFailed: 'containers' },
      preStart: null,
      allowMutableImages: false,
    },
  });

  const partial = validateConfigObject({
    worktree: { enabled: true },
    sandbox: { enabled: true, wsl_distro: 'Debian', health_service: null },
  });
  assert.equal(partial.worktree.enabled, true);
  assert.deepEqual(partial.worktree.copy, []);
  assert.equal(partial.sandbox.wslDistro, 'Debian');
  assert.equal(partial.sandbox.healthService, null);
  assert.equal(partial.sandbox.healthTimeout, 60);
});

test('validateConfigObject accepts null/valid pre_start and rejects invalid hook and opt-in values', () => {
  const base = { worktree: { enabled: true } };
  const valid = validateConfigObject({
    ...base,
    sandbox: { enabled: true, pre_start: 'make build', allow_mutable_images: true },
  });
  assert.equal(valid.sandbox.preStart, 'make build');
  assert.equal(valid.sandbox.allowMutableImages, true);
  const cleared = validateConfigObject({
    ...base,
    sandbox: { enabled: true, pre_start: null, allow_mutable_images: false },
  });
  assert.equal(cleared.sandbox.preStart, null);
  assert.equal(cleared.sandbox.allowMutableImages, false);

  for (const bad of ['', '   ', 123, true, [], {}, 'a\nb', 'a\rb', 'a\0b', 'a\u2028b', 'a\u2029b', 'a\u0007b']) {
    assertSliceError(
      () => validateConfigObject({ ...base, sandbox: { enabled: true, pre_start: bad } }),
      /sandbox\.pre_start/,
    );
  }
  for (const bad of ['true', 1, null, [], {}]) {
    assertSliceError(
      () => validateConfigObject({ ...base, sandbox: { enabled: true, allow_mutable_images: bad } }),
      /sandbox\.allow_mutable_images/,
    );
  }
});

test('loadConfig converts JSON parse errors into SliceError', (t) => {
  const root = makeTempRoot(t);
  writeConfig(root, '{"worktree": ');
  assertSliceError(() => loadConfig(root), /config|json/i);
});

test('rejects unknown keys at every config level', () => {
  const cases = [
    { worktree: { enabled: true }, mystery: true },
    { worktree: { enabled: true, extra: 1 } },
    { sandbox: { unknown_field: true } },
    { sandbox: { teardown: { on_failed: 'containers', extra: 'x' } } },
  ];

  for (const raw of cases) {
    assertSliceError(() => validateConfigObject(raw), /unknown|extra|mystery/i);
  }
});

test('rejects non-object config roots and invalid field types', () => {
  for (const raw of [null, [], 'text', 42]) {
    assertSliceError(() => validateConfigObject(raw));
  }
  assertSliceError(() => validateConfigObject({ worktree: null }));
  assertSliceError(() => validateConfigObject({ worktree: { enabled: 'yes' } }));
  assertSliceError(() => validateConfigObject({ worktree: { copy: '.env' } }));
  assertSliceError(() => validateConfigObject({ worktree: { copy: [''] } }));
  assertSliceError(() => validateConfigObject({ sandbox: { enabled: true, worktree: { enabled: true } } }));
  assertSliceError(() =>
    validateConfigObject({
      worktree: { enabled: true },
      sandbox: { enabled: true, wsl_distro: '' },
    }),
  );
  assertSliceError(() =>
    validateConfigObject({
      worktree: { enabled: true },
      sandbox: { enabled: true, compose_file: '' },
    }),
  );
  assertSliceError(() =>
    validateConfigObject({
      worktree: { enabled: true },
      sandbox: { enabled: true, health_service: '' },
    }),
  );
  assertSliceError(() =>
    validateConfigObject({
      worktree: { enabled: true },
      sandbox: { enabled: true, env: [] },
    }),
  );
  assertSliceError(() =>
    validateConfigObject({
      worktree: { enabled: true },
      sandbox: { enabled: true, env: { KEY: 123 } },
    }),
  );
});

test('rejects sandbox.enabled without worktree.enabled', () => {
  assertSliceError(
    () => validateConfigObject({ sandbox: { enabled: true } }),
    /worktree/i,
  );
  assertSliceError(
    () =>
      validateConfigObject({
        worktree: { enabled: false },
        sandbox: { enabled: true },
      }),
    /worktree/i,
  );
});

test('rejects reserved sandbox env keys', () => {
  for (const key of ['LOOPBACK_IP', 'COMPOSE_PROJECT_NAME']) {
    assertSliceError(
      () =>
        validateConfigObject({
          worktree: { enabled: true },
          sandbox: { enabled: true, env: { [key]: 'value' } },
        }),
      new RegExp(key),
    );
  }
});

test('rejects invalid runtime, teardown enums, and health timeouts', () => {
  const base = { worktree: { enabled: true } };
  assertSliceError(
    () => validateConfigObject({ ...base, sandbox: { enabled: true, runtime: 'docker' } }),
    /runtime|wsl-podman/i,
  );
  assertSliceError(
    () =>
      validateConfigObject({
        ...base,
        sandbox: { enabled: true, teardown: { on_verified_closed: 'delete' } },
      }),
    /on_verified_closed|teardown/i,
  );
  assertSliceError(
    () =>
      validateConfigObject({
        ...base,
        sandbox: { enabled: true, teardown: { on_failed: 'everything' } },
      }),
    /on_failed|teardown/i,
  );
  for (const timeout of [0, -1, '60', null, Number.POSITIVE_INFINITY]) {
    assertSliceError(
      () =>
        validateConfigObject({
          ...base,
          sandbox: { enabled: true, health_timeout: timeout },
        }),
      /health_timeout|timeout/i,
    );
  }
});

test('rejects unknown and malformed template tokens at load time', () => {
  const rawWithEnv = (value) => ({
    worktree: { enabled: true },
    sandbox: { enabled: true, env: { value } },
  });

  assertSliceError(() => validateConfigObject(rawWithEnv('http://{host}:{ip}')), /\{host\}|host/i);
  assertSliceError(() => validateConfigObject(rawWithEnv('value-{TOKEN}')), /TOKEN/);
  assertSliceError(() => validateConfigObject(rawWithEnv('${}')), /template|\$\{\}/i);
  assertSliceError(() => validateConfigObject(rawWithEnv('${123}')), /template|123/i);
  assertSliceError(() => validateConfigObject(rawWithEnv('value-{ip')), /template|token|\{/i);
  assertSliceError(() => validateConfigObject(rawWithEnv('${MISSING')), /template|\$\{/i);
});

test('loadConfig fails on missing ${VAR} naming the variable and keeps templates unrendered', (t) => {
  const root = makeTempRoot(t);
  writeConfig(
    root,
    JSON.stringify({
      worktree: { enabled: true },
      sandbox: {
        enabled: true,
        env: { dsn: 'postgresql://${PG_USER}:${PG_PASS}@{ip}:5432/db' },
      },
    }),
  );

  assert.throws(
    () => loadConfig(root, { env: { PG_USER: 'user' } }),
    (err) => {
      assert.ok(err instanceof SliceError);
      assert.match(err.message, /PG_PASS/);
      return true;
    },
  );

  const config = loadConfig(root, { env: { PG_USER: 'user', PG_PASS: 'secret' } });
  assert.equal(
    config.sandbox.env.dsn,
    'postgresql://${PG_USER}:${PG_PASS}@{ip}:5432/db',
  );
});

test('renderEnv expands ${VAR} first, then {ip} and {project}, overriding inherited env', () => {
  const sandboxConfig = {
    env: {
      pg_dsn: 'postgresql://${PG_USER}:${PG_PASS}@{ip}:5432/{project}',
      host_alias: '${HOST_PLACEHOLDER}',
      static_value: 'plain',
    },
  };
  const env = {
    PG_USER: 'alice',
    PG_PASS: '{ip}-secret',
    HOST_PLACEHOLDER: '{ip}',
    pg_dsn: 'inherited-dsn',
    static_value: 'inherited-static',
    UNRELATED: 'kept',
    LOOPBACK_IP: '127.0.0.99',
    COMPOSE_PROJECT_NAME: 'wrong-project',
  };

  const rendered = renderEnv(sandboxConfig, {
    ip: '127.0.0.7',
    project: 'sowa-demo-abcd1234',
    env,
  });

  assert.equal(
    rendered.pg_dsn,
    'postgresql://alice:127.0.0.7-secret@127.0.0.7:5432/sowa-demo-abcd1234',
  );
  assert.equal(rendered.host_alias, '127.0.0.7');
  assert.equal(rendered.static_value, 'plain');
  assert.equal(rendered.UNRELATED, 'kept');
  assert.equal(rendered.LOOPBACK_IP, '127.0.0.7');
  assert.equal(rendered.COMPOSE_PROJECT_NAME, 'sowa-demo-abcd1234');
});

test('renderEnv does not recursively expand ${VAR} introduced by a rendered value', () => {
  const sandboxConfig = { env: { value: '${A}' } };
  const rendered = renderEnv(sandboxConfig, {
    ip: '127.0.0.2',
    project: 'sowa-x-deadbeef',
    env: { A: '${B}', B: 'expanded' },
  });
  assert.equal(rendered.value, '${B}');
});

test('renderEnv fails on missing variables and invalid templates', () => {
  const env = { PRESENT: 'yes' };
  assert.throws(
    () =>
      renderEnv(
        { env: { value: '${MISSING_VAR}@{ip}' } },
        { ip: '127.0.0.2', project: 'sowa-x-deadbeef', env },
      ),
    (err) => {
      assert.ok(err instanceof SliceError);
      assert.match(err.message, /MISSING_VAR/);
      return true;
    },
  );
  assertSliceError(
    () =>
      renderEnv(
        { env: { value: '{unknown}' } },
        { ip: '127.0.0.2', project: 'sowa-x-deadbeef', env },
      ),
    /unknown/,
  );
});

test('canonicalSliceId normalizes, collapses separators, and rejects empty ids', () => {
  assert.equal(canonicalSliceId('  My Slice--Name!! '), 'my-slice-name');
  assert.equal(canonicalSliceId('Feature/ABC_123'), 'feature-abc-123');
  assert.equal(canonicalSliceId('AUTH'), canonicalSliceId(' Auth '));
  assert.equal(canonicalSliceId('My Feature'), 'my-feature');
  assert.equal(canonicalSliceId(canonicalSliceId('My Feature')), 'my-feature');
  assert.equal(canonicalSliceId('a'.repeat(48)), 'a'.repeat(48));

  for (const bad of ['', '   ', '---', '!!!', null, undefined, 42]) {
    assertSliceError(() => canonicalSliceId(bad));
  }
});

test('canonicalSliceId truncates long ids with a 39-char prefix and 8-hex hash', () => {
  const longFlat = 'a'.repeat(49);
  const expectedHash = crypto.createHash('sha256').update(longFlat).digest('hex').slice(0, 8);
  const truncated = canonicalSliceId(longFlat);
  assert.equal(truncated, `${'a'.repeat(39)}-${expectedHash}`);
  assert.equal(truncated.length, 48);
  assert.match(truncated, /^[a-z0-9][a-z0-9-]{0,47}$/);
  assert.equal(canonicalSliceId(truncated), truncated);

  const normalized = `${'b'.repeat(38)}-${'c'.repeat(20)}`;
  const hash = crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 8);
  const expected = `${'b'.repeat(38)}-${hash}`;
  assert.equal(canonicalSliceId(normalized), expected);
  assert.ok(canonicalSliceId(normalized).length < 48);
  assert.match(canonicalSliceId(normalized), /^[a-z0-9][a-z0-9-]{0,47}$/);

  const longMessy = `  ${'X'.repeat(20)} / ${'Y'.repeat(30)}  `;
  const normalizedLong = `${'x'.repeat(20)}-${'y'.repeat(30)}`;
  assert.equal(
    canonicalSliceId(longMessy),
    canonicalSliceId(normalizedLong),
  );
});

test('repoHash and composeProjectName are deterministic and bounded', (t) => {
  const root = makeTempRoot(t);
  const hash = repoHash(root);
  assert.match(hash, /^[0-9a-f]{8}$/);
  assert.equal(repoHash(root), hash);
  assert.equal(repoHash(`${root}${path.sep}`), hash);
  assert.equal(repoHash(root.toUpperCase()), hash);

  const project = composeProjectName('slice-one', root);
  assert.equal(project, `sowa-slice-one-${hash}`);
  assert.ok(project.length <= 63);
  assert.equal(composeProjectName(' Slice One ', root), project);

  const longProject = composeProjectName('a'.repeat(80), root);
  assert.match(longProject, /^sowa-[a-z0-9][a-z0-9-]{0,47}-[0-9a-f]{8}$/);
  assert.ok(longProject.length <= 63);
  assertSliceError(() => repoHash(''));
});
