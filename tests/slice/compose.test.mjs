import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SliceError } from '../../scripts/slice/errors.mjs';
import { scanManagedDotEnv, validateCompose } from '../../scripts/slice/compose.mjs';

const makeTempRoot = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sowa-compose-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const writeFile = (root, relPath, content) => {
  const target = path.join(root, relPath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
  return target;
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

test('validateCompose accepts exact tokens and returns sorted unique logical ports', (t) => {
  const root = makeTempRoot(t);
  const compose = writeFile(
    root,
    'docker-compose.yml',
    [
      'services:',
      '  postgres:',
      '    image: postgres:16',
      '    ports:',
      '      - "127.0.0.1:${SOWA_HOST_PORT_5432:?postgres host port}:5432"',
      '      - "127.0.0.1:${SOWA_HOST_PORT_6379:?redis host port}:6379"',
      '      - "127.0.0.1:${SOWA_HOST_PORT_5432:?duplicate}:15432"',
      '      # ${SOWA_HOST_PORT_9999:?ignored} LOOPBACK_IP=127.0.0.9 /udp',
      '      - "127.0.0.1:${SOWA_HOST_PORT_6380:?inline comment}:6380" # ${SOWA_HOST_PORT_1111:?ignored} /udp',
      '      - "127.0.0.1:${SOWA_HOST_PORT_6381:?hash # inside message}:6381"',
      '  web:',
      '    image: nginx',
      '',
    ].join('\n'),
  );

  const result = validateCompose({ root, composeFile: 'docker-compose.yml' });
  assert.deepEqual(result.logicalPorts, [5432, 6379, 6380, 6381]);
  assert.equal(result.composeAbs, compose);
  assert.equal(result.baseDir, path.resolve(root));
});

test('validateCompose allows zero tokens and ignores comments', (t) => {
  const root = makeTempRoot(t);
  writeFile(
    root,
    'docker-compose.yml',
    [
      '# extends: other.yml include: other.yml',
      'services:',
      '  app:',
      '    image: alpine:3',
      '    command: echo ok # LOOPBACK_IP ${SOWA_HOST_PORT_99999:?ignored}',
      '',
    ].join('\n'),
  );

  const result = validateCompose({ root, composeFile: 'docker-compose.yml' });
  assert.deepEqual(result.logicalPorts, []);
});

test('validateCompose rejects malformed and non-exact token forms', (t) => {
  const root = makeTempRoot(t);
  const badLines = [
    '      - "127.0.0.1:SOWA_HOST_PORT_5432:5432"',
    '      - "127.0.0.1:$SOWA_HOST_PORT_5432:5432"',
    '      - "127.0.0.1:${SOWA_HOST_PORT_5432:-5432}:5432"',
    '      - "127.0.0.1:$${SOWA_HOST_PORT_5432:?msg}:5432"',
    '      - "127.0.0.1:${SOWA_HOST_PORT_5432:?msg:5432"',
    '      - "127.0.0.1:${SOWA_HOST_PORT_5432}:5432"',
    '      - "127.0.0.1:${SOWA_HOST_PORT_5432:+5432}:5432"',
    '      - "127.0.0.1:${SOWA_HOST_PORT_5432?msg}:5432"',
    '      - "127.0.0.1:${SOWA_HOST_PORT_05432:?leading zero}:5432"',
    '      - "127.0.0.1:${SOWA_HOST_PORT_123456:?six digits}:5432"',
    '      - "127.0.0.1:${ SOWA_HOST_PORT_5432:?spaced}:5432"',
  ];

  for (const [index, line] of badLines.entries()) {
    const file = `bad-${index}.yml`;
    writeFile(root, file, ['services:', '  app:', '    ports:', line, ''].join('\n'));
    assertSliceError(
      () => validateCompose({ root, composeFile: file }),
      /SOWA_HOST_PORT/,
    );
  }
});

test('validateCompose rejects logical ports outside 1..65535', (t) => {
  const root = makeTempRoot(t);
  writeFile(
    root,
    'zero.yml',
    'services:\n  app:\n    ports:\n      - "127.0.0.1:${SOWA_HOST_PORT_0:?zero}:5432"\n',
  );
  writeFile(
    root,
    'too-big.yml',
    'services:\n  app:\n    ports:\n      - "127.0.0.1:${SOWA_HOST_PORT_70000:?too big}:5432"\n',
  );

  assertSliceError(() => validateCompose({ root, composeFile: 'zero.yml' }));
  assertSliceError(
    () => validateCompose({ root, composeFile: 'too-big.yml' }),
    /65535|70000|range/i,
  );
});

test('validateCompose rejects tokens on UDP lines', (t) => {
  const root = makeTempRoot(t);
  writeFile(
    root,
    'short.yml',
    'services:\n  app:\n    ports:\n      - "127.0.0.1:${SOWA_HOST_PORT_5432:?msg}:5432/udp"\n',
  );
  writeFile(
    root,
    'long.yml',
    'services:\n  app:\n    ports:\n      - { target: 53, published: "127.0.0.1:${SOWA_HOST_PORT_53:?msg}:53", protocol: udp }\n',
  );

  assertSliceError(() => validateCompose({ root, composeFile: 'short.yml' }), /udp/i);
  assertSliceError(() => validateCompose({ root, composeFile: 'long.yml' }), /udp/i);
});

test('validateCompose rejects LOOPBACK_IP outside comments and allows it in comments', (t) => {
  const root = makeTempRoot(t);
  writeFile(
    root,
    'bad-env.yml',
    'services:\n  app:\n    environment:\n      - LOOPBACK_IP=127.0.0.2\n',
  );
  writeFile(
    root,
    'bad-interp.yml',
    'services:\n  app:\n    environment:\n      - HOST=${LOOPBACK_IP}\n',
  );
  writeFile(
    root,
    'comment.yml',
    [
      '# LOOPBACK_IP=127.0.0.2',
      'services:',
      '  app:',
      '    environment:',
      '      # LOOPBACK_IP must stay unset',
      '      - NAME=value # LOOPBACK_IP',
      '',
    ].join('\n'),
  );

  assertSliceError(() => validateCompose({ root, composeFile: 'bad-env.yml' }), /LOOPBACK_IP/);
  assertSliceError(() => validateCompose({ root, composeFile: 'bad-interp.yml' }), /LOOPBACK_IP/);
  assert.deepEqual(validateCompose({ root, composeFile: 'comment.yml' }).logicalPorts, []);
});

test('validateCompose rejects extends and include mapping keys', (t) => {
  const root = makeTempRoot(t);
  writeFile(
    root,
    'extends.yml',
    'services:\n  api:\n    extends:\n      file: base.yml\n      service: api\n',
  );
  writeFile(root, 'include.yml', 'include:\n  - other.yml\n');
  writeFile(root, 'quoted-comment.yml', '# extends: other.yml\nservices:\n  api:\n    image: alpine\n');

  assertSliceError(() => validateCompose({ root, composeFile: 'extends.yml' }), /extends/i);
  assertSliceError(() => validateCompose({ root, composeFile: 'include.yml' }), /include/i);
  assert.deepEqual(validateCompose({ root, composeFile: 'quoted-comment.yml' }).logicalPorts, []);
});

test('validateCompose resolves nested compose file base directory and rejects escapes', (t) => {
  const root = makeTempRoot(t);
  const nested = writeFile(
    root,
    path.join('deploy', 'compose', 'docker-compose.yml'),
    'services:\n  pg:\n    ports:\n      - "127.0.0.1:${SOWA_HOST_PORT_5432:?m}:5432"\n',
  );

  const result = validateCompose({
    root,
    composeFile: 'deploy/compose/docker-compose.yml',
  });
  assert.equal(result.composeAbs, nested);
  assert.equal(result.baseDir, path.dirname(nested));
  assert.deepEqual(result.logicalPorts, [5432]);

  assertSliceError(
    () => validateCompose({ root, composeFile: 'missing.yml' }),
    /missing|not found|ENOENT/i,
  );
  assertSliceError(
    () => validateCompose({ root, composeFile: '../outside.yml' }),
    /inside|escape|relative|outside/i,
  );
  assertSliceError(
    () => validateCompose({ root, composeFile: nested }),
    /inside|absolute|relative|outside/i,
  );
  assertSliceError(() => validateCompose({ root, composeFile: '' }));
});

test('scanManagedDotEnv ignores comments and non-managed keys', (t) => {
  const dir = makeTempRoot(t);
  assert.deepEqual(scanManagedDotEnv(dir), []);

  writeFile(
    dir,
    '.env',
    [
      '# LOOPBACK_IP=127.0.0.9',
      '   # COMPOSE_PROJECT_NAME=ignored',
      '',
      'NORMAL_KEY=super-secret-normal-value',
      'export FOO=bar',
      'OTHER_HOST_PORT=not-managed-and-ignored',
      '',
    ].join('\n'),
  );
  const keys = scanManagedDotEnv(dir);
  assert.deepEqual(keys, ['NORMAL_KEY', 'FOO', 'OTHER_HOST_PORT']);
  assert.ok(keys.every((key) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)));
});

test('scanManagedDotEnv rejects managed keys without leaking values', (t) => {
  const cases = [
    {
      content: 'LOOPBACK_IP=127.0.0.9\n',
      key: 'LOOPBACK_IP',
      secret: '127.0.0.9',
    },
    {
      content: 'export COMPOSE_PROJECT_NAME=hidden-project-secret\n',
      key: 'COMPOSE_PROJECT_NAME',
      secret: 'hidden-project-secret',
    },
    {
      content: 'SOWA_HOST_PORT_5432=55432-secret\n',
      key: 'SOWA_HOST_PORT_5432',
      secret: '55432-secret',
    },
    {
      content: '  export   SOWA_HOST_PORT_6379 = 16379-secret # comment\n',
      key: 'SOWA_HOST_PORT_6379',
      secret: '16379-secret',
    },
    {
      content: '"LOOPBACK_IP"=quoted-loopback-secret\n',
      key: 'LOOPBACK_IP',
      secret: 'quoted-loopback-secret',
    },
    {
      content: "export 'SOWA_HOST_PORT_5432'='quoted-port-secret'\n",
      key: 'SOWA_HOST_PORT_5432',
      secret: 'quoted-port-secret',
    },
    {
      content: 'export "COMPOSE_PROJECT_NAME" = "quoted-project-secret"\n',
      key: 'COMPOSE_PROJECT_NAME',
      secret: 'quoted-project-secret',
    },
  ];

  for (const { content, key, secret } of cases) {
    const dir = makeTempRoot(t);
    writeFile(dir, '.env', content);
    assert.throws(
      () => scanManagedDotEnv(dir),
      (err) => {
        assert.ok(err instanceof SliceError);
        assert.match(err.message, new RegExp(key));
        assert.equal(err.message.includes(secret), false);
        assert.equal(JSON.stringify(err.details ?? {}).includes(secret), false);
        return true;
      },
    );
  }
});

test('scanManagedDotEnv reports all managed keys and never values', (t) => {
  const dir = makeTempRoot(t);
  writeFile(
    dir,
    '.env',
    [
      'export LOOPBACK_IP=value-one',
      'COMPOSE_PROJECT_NAME=value-two',
      'SOWA_HOST_PORT_5432=value-three',
      'SAFE=value-four',
      '',
    ].join('\n'),
  );

  assert.throws(
    () => scanManagedDotEnv(dir),
    (err) => {
      assert.ok(err instanceof SliceError);
      for (const key of ['LOOPBACK_IP', 'COMPOSE_PROJECT_NAME', 'SOWA_HOST_PORT_5432']) {
        assert.match(err.message, new RegExp(key));
      }
      for (const value of ['value-one', 'value-two', 'value-three', 'value-four']) {
        assert.equal(err.message.includes(value), false);
        assert.equal(JSON.stringify(err.details ?? {}).includes(value), false);
      }
      return true;
    },
  );
});
