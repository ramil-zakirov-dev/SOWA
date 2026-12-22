import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SliceError } from '../../scripts/slice/errors.mjs';
import {
  analyzeComposeServices,
  deriveCompose,
  deriveComposePath,
  evaluateComposeImagePolicy,
  scanManagedDotEnv,
  validateCompose,
} from '../../scripts/slice/compose.mjs';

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

const writeCompose = (root, relPath, lines) => {
  const content = Array.isArray(lines) ? `${lines.join('\n')}\n` : lines;
  return writeFile(root, relPath, content);
};

const expectSliceError = (fn, code, pattern) => {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof SliceError);
    assert.equal(err.name, 'SliceError');
    assert.equal(typeof err.code, 'string');
    if (code) assert.equal(err.code, code);
    if (pattern) assert.match(err.message, pattern);
    return true;
  });
};

const serviceMetadata = (name, image) => ({ name, image, hasBuild: false });

const policyEntry = (service, image, kind, reason) => ({
  service,
  image,
  kind,
  reason,
});

const portCompose = (portLines) => [
  'services:',
  '  app:',
  '    image: alpine',
  '    ports:',
  ...portLines,
];

test('deriveComposePath normalizes paths and returns the sibling derived path', () => {
  assert.equal(deriveComposePath('docker-compose.yml'), '.sowa-compose.generated.yml');
  assert.equal(deriveComposePath('infra/compose.yml'), 'infra/.sowa-compose.generated.yml');
  assert.equal(deriveComposePath('infra\\compose.yml'), 'infra/.sowa-compose.generated.yml');
  assert.equal(deriveComposePath('./docker-compose.yml'), '.sowa-compose.generated.yml');
  assert.equal(
    deriveComposePath('deploy/./compose/docker-compose.yml'),
    'deploy/compose/.sowa-compose.generated.yml',
  );
});

test('deriveComposePath rejects invalid paths and derived path conflicts', () => {
  for (const invalid of [
    '',
    '../x.yml',
    'infra/../x.yml',
    '/abs.yml',
    '\\abs.yml',
    'C:\\x.yml',
    'C:/x.yml',
    'a//b.yml',
    'a/b/',
    '.',
    './',
    'a\0b.yml',
  ]) {
    expectSliceError(
      () => deriveComposePath(invalid),
      'COMPOSE_PATH_INVALID',
    );
  }

  expectSliceError(
    () => deriveComposePath('.sowa-compose.generated.yml'),
    'COMPOSE_DERIVED_PATH_CONFLICT',
  );
  expectSliceError(
    () => deriveComposePath('infra/.sowa-compose.generated.yml'),
    'COMPOSE_DERIVED_PATH_CONFLICT',
  );

  if (process.platform === 'win32') {
    expectSliceError(
      () => deriveComposePath('infra/.SOWA-COMPOSE.GENERATED.YML'),
      'COMPOSE_DERIVED_PATH_CONFLICT',
    );
  } else {
    assert.equal(
      deriveComposePath('infra/.SOWA-COMPOSE.GENERATED.YML'),
      'infra/.sowa-compose.generated.yml',
    );
  }
});

test('validateCompose accepts exact tokens and returns sorted unique logical ports', (t) => {
  const root = makeTempRoot(t);
  const compose = writeCompose(root, 'docker-compose.yml', [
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
  ]);

  const result = validateCompose({ root, composeFile: 'docker-compose.yml' });
  assert.deepEqual(result.logicalPorts, [5432, 6379, 6380, 6381]);
  assert.equal(result.composeAbs, compose);
  assert.equal(result.baseDir, path.resolve(root));
  assert.equal(result.derivedRel, '.sowa-compose.generated.yml');
  assert.equal(result.derivedAbs, path.join(path.resolve(root), '.sowa-compose.generated.yml'));
  assert.deepEqual(result.interpolatedVars, []);
  assert.equal(result.requiresDerivation, false);
});

test('deriveCompose transforms standard short ports and scopes container_name', (t) => {
  const root = makeTempRoot(t);
  const original = [
    '# top comment',
    'services:',
    '  web:',
    '    image: nginx:1.27',
    '    command: echo ok && true',
    '    container_name: my-web',
    '    ports:',
    '      - "8234:8080"',
    '      - 127.0.0.1:8235:8081/tcp',
    "      - '0.0.0.0:8236:8082/tcp'",
    '      - 8237:8083 # inline comment',
    '      - "127.0.0.1:8234:8084"',
    '    environment:',
    '      FOO: bar # keep comment',
    '',
  ].join('\n');
  const compose = writeFile(root, 'docker-compose.yml', original);

  const first = deriveCompose({
    root,
    composeFile: 'docker-compose.yml',
    projectName: 'sowa-slice-one-abcd1234',
  });
  const second = deriveCompose({
    root,
    composeFile: 'docker-compose.yml',
    projectName: 'sowa-slice-one-abcd1234',
  });

  assert.deepEqual(first.logicalPorts, [8234, 8235, 8236, 8237]);
  assert.equal(first.composeAbs, compose);
  assert.equal(first.baseDir, path.resolve(root));
  assert.equal(first.derivedRel, '.sowa-compose.generated.yml');
  assert.equal(first.derivedAbs, path.join(path.resolve(root), '.sowa-compose.generated.yml'));
  assert.deepEqual(first.interpolatedVars, []);
  assert.equal(first.requiresDerivation, true);
  assert.equal(first.content, second.content);
  assert.deepEqual(first, second);
  assert.equal(
    first.content,
    [
      '# Generated by SOWA; do not edit.',
      '# top comment',
      'services:',
      '  web:',
      '    image: nginx:1.27',
      '    command: echo ok && true',
      '    container_name: "sowa-slice-one-abcd1234-my-web"',
      '    ports:',
      '      - "127.0.0.1:${SOWA_HOST_PORT_8234:?SOWA host port 8234}:8080"',
      '      - "127.0.0.1:${SOWA_HOST_PORT_8235:?SOWA host port 8235}:8081"',
      '      - "127.0.0.1:${SOWA_HOST_PORT_8236:?SOWA host port 8236}:8082"',
      '      - "127.0.0.1:${SOWA_HOST_PORT_8237:?SOWA host port 8237}:8083"',
      '      - "127.0.0.1:${SOWA_HOST_PORT_8234:?SOWA host port 8234}:8084"',
      '    environment:',
      '      FOO: bar # keep comment',
      '',
    ].join('\n'),
  );
  assert.equal(fs.readFileSync(compose, 'utf8'), original);
  assert.equal(fs.existsSync(first.derivedAbs), false);
});

test('deriveCompose handles long syntax in any key order and removes continuation lines', (t) => {
  const root = makeTempRoot(t);
  writeCompose(root, 'docker-compose.yml', [
    'services:',
    '  app:',
    '    image: alpine',
    '    ports:',
    '      # item comment',
    '      - published: "8234"',
    '        target: "8080"',
    '      - target: 8081',
    '        published: 8235',
    '        host_ip: 0.0.0.0',
    '        protocol: tcp',
    '      - host_ip: 127.0.0.1',
    '        protocol: tcp',
    '        target: "8082"',
    '        published: "8236"',
  ]);

  const result = deriveCompose({
    root,
    composeFile: 'docker-compose.yml',
    projectName: 'sowa-s',
  });

  assert.deepEqual(result.logicalPorts, [8234, 8235, 8236]);
  assert.equal(result.requiresDerivation, true);
  assert.equal(
    result.content,
    [
      '# Generated by SOWA; do not edit.',
      'services:',
      '  app:',
      '    image: alpine',
      '    ports:',
      '      # item comment',
      '      - "127.0.0.1:${SOWA_HOST_PORT_8234:?SOWA host port 8234}:8080"',
      '      - "127.0.0.1:${SOWA_HOST_PORT_8235:?SOWA host port 8235}:8081"',
      '      - "127.0.0.1:${SOWA_HOST_PORT_8236:?SOWA host port 8236}:8082"',
      '',
    ].join('\n'),
  );
});

test('deriveCompose preserves legacy token messages and normalizes host binding', (t) => {
  const root = makeTempRoot(t);
  writeCompose(root, 'short.yml', [
    'services:',
    '  db:',
    '    ports:',
    '      - "0.0.0.0:${SOWA_HOST_PORT_5432:?postgres host port}:5432"',
  ]);
  writeCompose(root, 'long.yml', [
    'services:',
    '  db:',
    '    ports:',
    '      - target: 5432',
    '        published: "${SOWA_HOST_PORT_5432:?long host port}"',
    '        protocol: tcp',
  ]);

  const shortResult = deriveCompose({
    root,
    composeFile: 'short.yml',
    projectName: 'proj',
  });
  const longResult = deriveCompose({
    root,
    composeFile: 'long.yml',
    projectName: 'proj',
  });

  assert.equal(shortResult.requiresDerivation, false);
  assert.equal(longResult.requiresDerivation, false);
  assert.match(
    shortResult.content,
    / {6}- "127\.0\.0\.1:\$\{SOWA_HOST_PORT_5432:\?postgres host port\}:5432"/,
  );
  assert.match(
    longResult.content,
    / {6}- "127\.0\.0\.1:\$\{SOWA_HOST_PORT_5432:\?long host port\}:5432"/,
  );
  assert.deepEqual(shortResult.logicalPorts, [5432]);
  assert.deepEqual(longResult.logicalPorts, [5432]);
});

test('validateCompose allows services without token ports and ignores comments', (t) => {
  const root = makeTempRoot(t);
  writeCompose(root, 'docker-compose.yml', [
    '# extends: other.yml include: other.yml LOOPBACK_IP ${COMPOSE_PROJECT_NAME}',
    'services:',
    '  app:',
    '    image: alpine:3',
    '    command: echo ok # LOOPBACK_IP ${SOWA_HOST_PORT_99999:?ignored}',
  ]);

  const result = validateCompose({ root, composeFile: 'docker-compose.yml' });
  assert.deepEqual(result.logicalPorts, []);
  assert.deepEqual(result.interpolatedVars, []);
  assert.equal(result.requiresDerivation, false);
});

test('requiresDerivation matches legacy token and container_name rules', (t) => {
  const root = makeTempRoot(t);
  const cases = [
    {
      file: 'plain.yml',
      lines: portCompose(['      - "8234:8080"']),
      expected: true,
    },
    {
      file: 'container-only.yml',
      lines: [
        'services:',
        '  app:',
        '    image: alpine',
        '    container_name: app',
      ],
      expected: true,
    },
    {
      file: 'legacy-only.yml',
      lines: portCompose([
        '      - "127.0.0.1:${SOWA_HOST_PORT_5432:?m}:5432"',
      ]),
      expected: false,
    },
    {
      file: 'legacy-container.yml',
      lines: [
        'services:',
        '  app:',
        '    image: alpine',
        '    container_name: app',
        '    ports:',
        '      - "${SOWA_HOST_PORT_5432:?m}:5432"',
      ],
      expected: false,
    },
    {
      file: 'none.yml',
      lines: ['services:', '  app:', '    image: alpine'],
      expected: false,
    },
    {
      file: 'mixed.yml',
      lines: portCompose([
        '      - "${SOWA_HOST_PORT_5432:?m}:5432"',
        '      - "8234:8080"',
      ]),
      expected: true,
    },
  ];

  for (const entry of cases) {
    writeCompose(root, entry.file, entry.lines);
    const validated = validateCompose({ root, composeFile: entry.file });
    assert.equal(validated.requiresDerivation, entry.expected, entry.file);
    const derived = deriveCompose({
      root,
      composeFile: entry.file,
      projectName: 'proj',
    });
    assert.equal(derived.requiresDerivation, entry.expected, entry.file);
  }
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
    writeCompose(root, file, ['services:', '  app:', '    ports:', line]);
    expectSliceError(
      () => validateCompose({ root, composeFile: file }),
      'COMPOSE_INVALID_TOKEN',
      /SOWA_HOST_PORT/,
    );
  }
});

test('validateCompose rejects tokens with unsafe message characters', (t) => {
  const root = makeTempRoot(t);
  const badLines = [
    "      - '127.0.0.1:${SOWA_HOST_PORT_5432:?bad \" msg}:5432'",
    "      - '127.0.0.1:${SOWA_HOST_PORT_5432:?bad \\ msg}:5432'",
    "      - '127.0.0.1:${SOWA_HOST_PORT_5432:?bad { msg}:5432'",
    "      - '127.0.0.1:${SOWA_HOST_PORT_5432:?bad $ msg}:5432'",
    '      - "127.0.0.1:${SOWA_HOST_PORT_5432:?bad\u0001msg}:5432"',
  ];

  for (const [index, line] of badLines.entries()) {
    const file = `unsafe-${index}.yml`;
    writeCompose(root, file, ['services:', '  app:', '    ports:', line]);
    expectSliceError(
      () => validateCompose({ root, composeFile: file }),
      'COMPOSE_INVALID_TOKEN',
      /SOWA_HOST_PORT/,
    );
  }
});

test('validateCompose rejects exact tokens outside published host-port position', (t) => {
  const root = makeTempRoot(t);
  const files = {
    'env.yml': [
      'services:',
      '  app:',
      '    environment:',
      '      - TOKEN=${SOWA_HOST_PORT_5432:?msg}',
    ],
    'command.yml': [
      'services:',
      '  app:',
      '    command: "echo ${SOWA_HOST_PORT_5432:?msg}"',
    ],
    'labels.yml': [
      'services:',
      '  app:',
      '    labels:',
      '      port: "${SOWA_HOST_PORT_5432:?msg}"',
    ],
    'unbraced.yml': [
      'services:',
      '  app:',
      '    command: SOWA_HOST_PORT_5432',
    ],
    'container-name.yml': [
      'services:',
      '  app:',
      '    container_name: "${SOWA_HOST_PORT_5432:?msg}"',
    ],
  };

  for (const [file, lines] of Object.entries(files)) {
    writeCompose(root, file, lines);
    expectSliceError(
      () => validateCompose({ root, composeFile: file }),
      'COMPOSE_INVALID_TOKEN',
      /SOWA_HOST_PORT/,
    );
  }
});

test('validateCompose rejects logical ports outside 1..65535', (t) => {
  const root = makeTempRoot(t);
  writeCompose(root, 'zero.yml', portCompose([
    '      - "127.0.0.1:${SOWA_HOST_PORT_0:?zero}:5432"',
  ]));
  writeCompose(root, 'too-big.yml', portCompose([
    '      - "127.0.0.1:${SOWA_HOST_PORT_70000:?too big}:5432"',
  ]));

  expectSliceError(
    () => validateCompose({ root, composeFile: 'zero.yml' }),
    'COMPOSE_INVALID_TOKEN',
  );
  expectSliceError(
    () => validateCompose({ root, composeFile: 'too-big.yml' }),
    'COMPOSE_PORT_RANGE',
    /65535|70000|range/i,
  );
});

test('validateCompose rejects UDP entries and unsupported protocols', (t) => {
  const root = makeTempRoot(t);
  writeCompose(root, 'short-udp.yml', portCompose([
    '      - "127.0.0.1:${SOWA_HOST_PORT_5432:?msg}:5432/udp"',
  ]));
  writeCompose(root, 'long-udp.yml', [
    'services:',
    '  app:',
    '    image: alpine',
    '    ports:',
    '      - target: 53',
    '        published: 5353',
    '        protocol: udp',
  ]);
  writeCompose(root, 'uppercase-tcp.yml', portCompose([
    '      - "8234:8080/TCP"',
  ]));
  writeCompose(root, 'sctp.yml', portCompose([
    '      - "8234:8080/sctp"',
  ]));

  expectSliceError(
    () => validateCompose({ root, composeFile: 'short-udp.yml' }),
    'COMPOSE_UDP_UNSUPPORTED',
    /udp/i,
  );
  expectSliceError(
    () => validateCompose({ root, composeFile: 'long-udp.yml' }),
    'COMPOSE_UDP_UNSUPPORTED',
    /udp/i,
  );
  expectSliceError(
    () => validateCompose({ root, composeFile: 'uppercase-tcp.yml' }),
    'COMPOSE_UNSUPPORTED_PORT',
  );
  expectSliceError(
    () => validateCompose({ root, composeFile: 'sctp.yml' }),
    'COMPOSE_UNSUPPORTED_PORT',
  );
});

test('validateCompose rejects unsupported short port syntax', (t) => {
  const root = makeTempRoot(t);
  const cases = [
    ['      - "8080"', 'COMPOSE_UNSUPPORTED_PORT'],
    ['      - "8000-8005:8000-8005"', 'COMPOSE_UNSUPPORTED_PORT'],
    ['      - "8000:8000-8005"', 'COMPOSE_UNSUPPORTED_PORT'],
    ['      - "192.168.1.1:8234:8080"', 'COMPOSE_UNSUPPORTED_PORT'],
    ['      - "127.0.0.2:8234:8080"', 'COMPOSE_UNSUPPORTED_PORT'],
    ['      - "[::1]:8234:8080"', 'COMPOSE_UNSUPPORTED_PORT'],
    ['      - "${WEB_PORT}:8080"', 'COMPOSE_UNSUPPORTED_PORT'],
    ['      - "8234:${APP_PORT}"', 'COMPOSE_UNSUPPORTED_PORT'],
    ['      - "08234:8080"', 'COMPOSE_UNSUPPORTED_PORT'],
    ['      - "8234:080"', 'COMPOSE_UNSUPPORTED_PORT'],
    ['      - "70000:8080"', 'COMPOSE_UNSUPPORTED_PORT'],
    ['      - "8234:70000"', 'COMPOSE_UNSUPPORTED_PORT'],
    ['      - "8234:"', 'COMPOSE_UNSUPPORTED_PORT'],
    ['      - "8234:8080/tcp/extra"', 'COMPOSE_UNSUPPORTED_PORT'],
  ];

  for (const [index, [line, code]] of cases.entries()) {
    const file = `short-bad-${index}.yml`;
    writeCompose(root, file, portCompose([line]));
    expectSliceError(
      () => validateCompose({ root, composeFile: file }),
      code,
      undefined,
    );
  }
});

test('validateCompose rejects unsupported long port syntax', (t) => {
  const root = makeTempRoot(t);
  const cases = [
    {
      name: 'unknown-key',
      lines: ['      - target: 8080', '        published: 8234', '        mode: host'],
      code: 'COMPOSE_UNSUPPORTED_PORT',
    },
    {
      name: 'missing-target',
      lines: ['      - published: 8234'],
      code: 'COMPOSE_UNSUPPORTED_PORT',
    },
    {
      name: 'missing-published',
      lines: ['      - target: 8080'],
      code: 'COMPOSE_UNSUPPORTED_PORT',
    },
    {
      name: 'duplicate-key',
      lines: ['      - target: 8080', '        target: 8081', '        published: 8234'],
      code: 'COMPOSE_UNSUPPORTED_SYNTAX',
    },
    {
      name: 'bare-dash',
      lines: ['      -', '        target: 8080', '        published: 8234'],
      code: 'COMPOSE_UNSUPPORTED_SYNTAX',
    },
    {
      name: 'protocol-uppercase',
      lines: ['      - target: 8080', '        published: 8234', '        protocol: TCP'],
      code: 'COMPOSE_UNSUPPORTED_PORT',
    },
    {
      name: 'protocol-udp',
      lines: ['      - target: 8080', '        published: 8234', '        protocol: udp'],
      code: 'COMPOSE_UDP_UNSUPPORTED',
    },
    {
      name: 'protocol-sctp',
      lines: ['      - target: 8080', '        published: 8234', '        protocol: sctp'],
      code: 'COMPOSE_UNSUPPORTED_PORT',
    },
    {
      name: 'leading-zero-target',
      lines: ['      - target: "08080"', '        published: 8234'],
      code: 'COMPOSE_UNSUPPORTED_PORT',
    },
    {
      name: 'leading-zero-published',
      lines: ['      - target: 8080', '        published: "08234"'],
      code: 'COMPOSE_UNSUPPORTED_PORT',
    },
    {
      name: 'range-target',
      lines: ['      - target: "8000-8005"', '        published: 8234'],
      code: 'COMPOSE_UNSUPPORTED_PORT',
    },
    {
      name: 'ipv6-host',
      lines: ['      - target: 8080', '        published: 8234', '        host_ip: "::1"'],
      code: 'COMPOSE_UNSUPPORTED_PORT',
    },
    {
      name: 'unsupported-host',
      lines: ['      - target: 8080', '        published: 8234', '        host_ip: 192.168.1.1'],
      code: 'COMPOSE_UNSUPPORTED_PORT',
    },
    {
      name: 'dynamic-published',
      lines: ['      - target: 8080', '        published: "${PUB_PORT}"'],
      code: 'COMPOSE_UNSUPPORTED_PORT',
    },
    {
      name: 'token-in-target',
      lines: ['      - target: "${SOWA_HOST_PORT_5432:?msg}"', '        published: 8234'],
      code: 'COMPOSE_INVALID_TOKEN',
    },
  ];

  for (const entry of cases) {
    const file = `long-bad-${entry.name}.yml`;
    writeCompose(root, file, [
      'services:',
      '  app:',
      '    image: alpine',
      '    ports:',
      ...entry.lines,
    ]);
    expectSliceError(
      () => validateCompose({ root, composeFile: file }),
      entry.code,
    );
  }
});

test('validateCompose rejects anchors, aliases, merge keys, and flow style', (t) => {
  const root = makeTempRoot(t);
  const cases = {
    'anchor.yml': ['services:', '  app:', '    image: &img alpine'],
    'alias.yml': ['services:', '  app:', '    image: *img'],
    'merge.yml': ['services:', '  app:', '    <<: *defaults'],
    'top-anchor.yml': ['x-common: &common', '  image: alpine', 'services:', '  app:', '    image: *common'],
    'flow-services.yml': ['services: { app: { image: alpine } }'],
    'flow-services-list.yml': ['services: [app]'],
    'flow-ports-list.yml': ['services:', '  app:', '    ports: [ "8234:8080" ]'],
    'flow-ports-map.yml': ['services:', '  app:', '    ports: { target: 8080, published: 8234 }'],
    'flow-port-item.yml': [
      'services:',
      '  app:',
      '    ports:',
      '      - { target: 8080, published: 8234, protocol: udp }',
    ],
    'flow-container.yml': ['services:', '  app:', '    container_name: [web]'],
  };

  for (const [file, lines] of Object.entries(cases)) {
    writeCompose(root, file, lines);
    expectSliceError(
      () => validateCompose({ root, composeFile: file }),
      'COMPOSE_UNSUPPORTED_SYNTAX',
    );
  }
});

test('validateCompose rejects tabs, multi-document markers, and bad services structure', (t) => {
  const root = makeTempRoot(t);
  const cases = {
    'tabs.yml': 'services:\n\tapp:\n\t\timage: alpine\n',
    'doc-start.yml': '---\nservices:\n  app:\n    image: alpine\n',
    'doc-end.yml': 'services:\n  app:\n    image: alpine\n...\n',
    'no-services.yml': 'version: "3"\n',
    'empty-services.yml': 'services:\n',
    'comment-services.yml': 'services:\n  # no services\n',
    'flow-empty-services.yml': 'services: {}\n',
    'duplicate-services-key.yml': 'services:\n  app:\n    image: a\nservices:\n  web:\n    image: b\n',
    'duplicate-service.yml': 'services:\n  app:\n    image: a\n  app:\n    image: b\n',
    'duplicate-container-key.yml': [
      'services:',
      '  app:',
      '    container_name: one',
      '    container_name: two',
    ].join('\n'),
  };

  for (const [file, content] of Object.entries(cases)) {
    writeFile(root, file, content);
    expectSliceError(
      () => validateCompose({ root, composeFile: file }),
      'COMPOSE_UNSUPPORTED_SYNTAX',
    );
  }
});

test('validateCompose rejects invalid and duplicate container_name values', (t) => {
  const root = makeTempRoot(t);
  const cases = {
    'interpolated.yml': ['services:', '  app:', '    container_name: app-${ENV}'],
    'quoted-interpolated.yml': ['services:', '  app:', '    container_name: "${COMPOSE_PROJECT_NAME}"'],
    'space.yml': ['services:', '  app:', '    container_name: "bad name"'],
    'leading-dash.yml': ['services:', '  app:', '    container_name: -bad'],
    'empty.yml': ['services:', '  app:', '    container_name: ""'],
    'missing.yml': ['services:', '  app:', '    container_name:'],
    'duplicate.yml': [
      'services:',
      '  one:',
      '    container_name: shared',
      '  two:',
      '    container_name: "shared"',
    ],
  };

  for (const [file, lines] of Object.entries(cases)) {
    writeCompose(root, file, lines);
    expectSliceError(
      () => validateCompose({ root, composeFile: file }),
      'COMPOSE_INVALID_CONTAINER_NAME',
    );
  }
});

test('deriveCompose validates projectName and derived container_name length', (t) => {
  const root = makeTempRoot(t);
  const longLiteral = 'a'.repeat(251);
  writeCompose(root, 'long-literal.yml', [
    'services:',
    '  app:',
    `    container_name: ${longLiteral}`,
  ]);
  writeCompose(root, 'plain.yml', portCompose(['      - "8234:8080"']));
  writeCompose(root, 'boundary.yml', [
    'services:',
    '  app:',
    `    container_name: ${'a'.repeat(250)}`,
  ]);
  writeCompose(root, 'container.yml', [
    'services:',
    '  app:',
    '    container_name: app',
  ]);

  for (const projectName of ['', '-bad', 'bad name', 'bad/name', '$project', null, 42]) {
    expectSliceError(
      () => deriveCompose({ root, composeFile: 'plain.yml', projectName }),
      'COMPOSE_INVALID_ARGS',
    );
  }

  expectSliceError(
    () => deriveCompose({ root, composeFile: 'long-literal.yml', projectName: 'proj' }),
    'COMPOSE_INVALID_CONTAINER_NAME',
  );
  expectSliceError(
    () => deriveCompose({
      root,
      composeFile: 'container.yml',
      projectName: `p${'a'.repeat(253)}`,
    }),
    'COMPOSE_INVALID_CONTAINER_NAME',
  );
  assert.equal(
    validateCompose({ root, composeFile: 'long-literal.yml' }).requiresDerivation,
    true,
  );
  const boundary = deriveCompose({
    root,
    composeFile: 'boundary.yml',
    projectName: 'proj',
  });
  assert.equal(boundary.content.includes(`"proj-${'a'.repeat(250)}"`), true);
});

test('validateCompose rejects LOOPBACK_IP outside comments and allows it in comments', (t) => {
  const root = makeTempRoot(t);
  writeCompose(root, 'bad-env.yml', [
    'services:',
    '  app:',
    '    environment:',
    '      - LOOPBACK_IP=127.0.0.2',
  ]);
  writeCompose(root, 'bad-interp.yml', [
    'services:',
    '  app:',
    '    environment:',
    '      - HOST=${LOOPBACK_IP}',
  ]);
  writeCompose(root, 'comment.yml', [
    '# LOOPBACK_IP=127.0.0.2',
    'services:',
    '  app:',
    '    environment:',
    '      # LOOPBACK_IP must stay unset',
    '      - NAME=value # LOOPBACK_IP',
  ]);

  expectSliceError(
    () => validateCompose({ root, composeFile: 'bad-env.yml' }),
    'COMPOSE_LOOPBACK_IP',
    /LOOPBACK_IP/,
  );
  expectSliceError(
    () => validateCompose({ root, composeFile: 'bad-interp.yml' }),
    'COMPOSE_LOOPBACK_IP',
    /LOOPBACK_IP/,
  );
  assert.deepEqual(validateCompose({ root, composeFile: 'comment.yml' }).logicalPorts, []);
});

test('validateCompose rejects extends and include mapping keys', (t) => {
  const root = makeTempRoot(t);
  writeCompose(root, 'extends.yml', [
    'services:',
    '  api:',
    '    extends:',
    '      file: base.yml',
    '      service: api',
  ]);
  writeCompose(root, 'include.yml', ['include:', '  - other.yml']);
  writeCompose(root, 'quoted-comment.yml', [
    '# extends: other.yml',
    'services:',
    '  api:',
    '    image: alpine',
  ]);

  expectSliceError(
    () => validateCompose({ root, composeFile: 'extends.yml' }),
    'COMPOSE_UNSUPPORTED_KEY',
    /extends/i,
  );
  expectSliceError(
    () => validateCompose({ root, composeFile: 'include.yml' }),
    'COMPOSE_UNSUPPORTED_KEY',
    /include/i,
  );
  assert.deepEqual(
    validateCompose({ root, composeFile: 'quoted-comment.yml' }).logicalPorts,
    [],
  );
});

test('validateCompose collects COMPOSE_PROJECT_NAME interpolation outside comments', (t) => {
  const root = makeTempRoot(t);
  writeCompose(root, 'interp.yml', [
    '# ${COMPOSE_PROJECT_NAME}',
    'services:',
    '  app:',
    '    image: alpine',
    '    environment:',
    '      NAME: ${COMPOSE_PROJECT_NAME}',
    '      LITERAL: $$COMPOSE_PROJECT_NAME',
  ]);
  assert.deepEqual(
    validateCompose({ root, composeFile: 'interp.yml' }).interpolatedVars,
    ['COMPOSE_PROJECT_NAME'],
  );

  writeCompose(root, 'escaped.yml', [
    'services:',
    '  app:',
    '    image: alpine',
    '    environment:',
    '      LITERAL: $$COMPOSE_PROJECT_NAME $${COMPOSE_PROJECT_NAME}',
  ]);
  assert.deepEqual(
    validateCompose({ root, composeFile: 'escaped.yml' }).interpolatedVars,
    [],
  );
});

test('block scalars scan scalar content for interpolation and reserved references', (t) => {
  const root = makeTempRoot(t);
  writeCompose(root, 'interp.yml', [
    'services:',
    '  app:',
    '    command: |',
    '      echo start',
    '      # ${COMPOSE_PROJECT_NAME}',
    '      echo ${COMPOSE_PROJECT_NAME}',
    '      echo $$COMPOSE_PROJECT_NAME $${COMPOSE_PROJECT_NAME}',
  ]);
  const interp = validateCompose({ root, composeFile: 'interp.yml' });
  assert.deepEqual(interp.interpolatedVars, ['COMPOSE_PROJECT_NAME']);
  assert.equal(interp.requiresDerivation, false);
  const derived = deriveCompose({
    root,
    composeFile: 'interp.yml',
    projectName: 'proj',
  });
  assert.ok(derived.content.includes('      # ${COMPOSE_PROJECT_NAME}\n'));
  assert.ok(derived.content.includes('      echo $$COMPOSE_PROJECT_NAME $${COMPOSE_PROJECT_NAME}\n'));

  writeCompose(root, 'escaped.yml', [
    'services:',
    '  app:',
    '    command: >',
    '      echo $$COMPOSE_PROJECT_NAME $${COMPOSE_PROJECT_NAME}',
  ]);
  assert.deepEqual(
    validateCompose({ root, composeFile: 'escaped.yml' }).interpolatedVars,
    [],
  );

  writeCompose(root, 'token.yml', [
    'services:',
    '  app:',
    '    command: |',
    '      # ${SOWA_HOST_PORT_5432:?x}',
  ]);
  expectSliceError(
    () => validateCompose({ root, composeFile: 'token.yml' }),
    'COMPOSE_INVALID_TOKEN',
    /SOWA_HOST_PORT/,
  );

  writeCompose(root, 'loopback.yml', [
    'services:',
    '  app:',
    '    command: |',
    '      # LOOPBACK_IP=127.0.0.2',
  ]);
  expectSliceError(
    () => validateCompose({ root, composeFile: 'loopback.yml' }),
    'COMPOSE_LOOPBACK_IP',
    /LOOPBACK_IP/,
  );
});

test('block scalar bodies are skipped for structural parsing and preserved verbatim', (t) => {
  const root = makeTempRoot(t);
  writeCompose(root, 'body.yml', [
    'services:',
    '  app:',
    '    image: alpine',
    '    notes: |',
    '      ports: [ "1234:80" ]',
    '      <<: *defaults',
    '      extends: base',
  ]);

  const result = validateCompose({ root, composeFile: 'body.yml' });
  assert.deepEqual(result.logicalPorts, []);
  const derived = deriveCompose({
    root,
    composeFile: 'body.yml',
    projectName: 'proj',
  });
  assert.ok(derived.content.includes('      ports: [ "1234:80" ]\n'));
  assert.ok(derived.content.includes('      <<: *defaults\n'));
  assert.ok(derived.content.includes('      extends: base\n'));
});

test('validateCompose resolves nested compose file base directory and rejects escapes', (t) => {
  const root = makeTempRoot(t);
  const nested = writeCompose(root, path.join('deploy', 'compose', 'docker-compose.yml'), [
    'services:',
    '  pg:',
    '    ports:',
    '      - "127.0.0.1:${SOWA_HOST_PORT_5432:?m}:5432"',
  ]);

  const result = validateCompose({
    root,
    composeFile: 'deploy/compose/docker-compose.yml',
  });
  assert.equal(result.composeAbs, nested);
  assert.equal(result.baseDir, path.dirname(nested));
  assert.equal(result.derivedRel, 'deploy/compose/.sowa-compose.generated.yml');
  assert.equal(result.derivedAbs, path.join(path.dirname(nested), '.sowa-compose.generated.yml'));
  assert.deepEqual(result.logicalPorts, [5432]);

  expectSliceError(
    () => validateCompose({ root, composeFile: 'missing.yml' }),
    'COMPOSE_FILE_MISSING',
    /missing|not found|ENOENT/i,
  );
  expectSliceError(
    () => validateCompose({ root, composeFile: '../outside.yml' }),
    'COMPOSE_PATH_INVALID',
    /inside|escape|relative|outside/i,
  );
  expectSliceError(
    () => validateCompose({ root, composeFile: nested }),
    'COMPOSE_PATH_INVALID',
    /inside|absolute|relative|outside/i,
  );
  expectSliceError(
    () => validateCompose({ root, composeFile: '' }),
    'COMPOSE_PATH_INVALID',
  );

  writeCompose(root, '.sowa-compose.generated.yml', ['services:', '  app:', '    image: alpine']);
  expectSliceError(
    () => validateCompose({ root, composeFile: '.sowa-compose.generated.yml' }),
    'COMPOSE_DERIVED_PATH_CONFLICT',
  );
});

test('deriveCompose accepts BOM and CRLF input and emits LF with final newline', (t) => {
  const root = makeTempRoot(t);
  writeFile(
    root,
    'docker-compose.yml',
    '\uFEFFservices:\r\n  app:\r\n    ports:\r\n      - "8234:8080"',
  );

  const result = deriveCompose({
    root,
    composeFile: 'docker-compose.yml',
    projectName: 'proj',
  });
  assert.equal(
    result.content,
    [
      '# Generated by SOWA; do not edit.',
      'services:',
      '  app:',
      '    ports:',
      '      - "127.0.0.1:${SOWA_HOST_PORT_8234:?SOWA host port 8234}:8080"',
      '',
    ].join('\n'),
  );
  assert.equal(result.content.includes('\r'), false);
  assert.equal(result.content.endsWith('\n'), true);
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

test('scanManagedDotEnv allows LOOPBACK_IP and non-interpolated COMPOSE_PROJECT_NAME', (t) => {
  const dir = makeTempRoot(t);
  writeFile(
    dir,
    '.env',
    [
      'Z_KEY=z-secret',
      'COMPOSE_PROJECT_NAME=project-secret',
      'LOOPBACK_IP=127.0.0.99',
      'A_KEY=a-secret',
      'DUPLICATE=one',
      'DUPLICATE=two',
      '',
    ].join('\n'),
  );

  assert.deepEqual(scanManagedDotEnv(dir), [
    'Z_KEY',
    'COMPOSE_PROJECT_NAME',
    'LOOPBACK_IP',
    'A_KEY',
    'DUPLICATE',
  ]);
  assert.deepEqual(
    scanManagedDotEnv(dir, { interpolatedVars: ['OTHER_VAR'] }),
    ['Z_KEY', 'COMPOSE_PROJECT_NAME', 'LOOPBACK_IP', 'A_KEY', 'DUPLICATE'],
  );
});

test('scanManagedDotEnv rejects interpolated COMPOSE_PROJECT_NAME without leaking values', (t) => {
  const dir = makeTempRoot(t);
  writeFile(
    dir,
    '.env',
    [
      'LOOPBACK_IP=value-one',
      'COMPOSE_PROJECT_NAME=hidden-project-secret',
      'SAFE=value-four',
      '',
    ].join('\n'),
  );

  assert.throws(
    () => scanManagedDotEnv(dir, { interpolatedVars: ['COMPOSE_PROJECT_NAME'] }),
    (err) => {
      assert.ok(err instanceof SliceError);
      assert.equal(err.code, 'COMPOSE_DOTENV_MANAGED_KEY');
      assert.match(err.message, /COMPOSE_PROJECT_NAME/);
      assert.equal(/LOOPBACK_IP/.test(err.message), false);
      assert.deepEqual(err.details.keys, ['COMPOSE_PROJECT_NAME']);
      for (const value of ['value-one', 'hidden-project-secret', 'value-four']) {
        assert.equal(err.message.includes(value), false);
        assert.equal(JSON.stringify(err.details ?? {}).includes(value), false);
      }
      return true;
    },
  );
});

test('scanManagedDotEnv always rejects SOWA_HOST_PORT keys without leaking values', (t) => {
  const cases = [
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
      content: "export 'SOWA_HOST_PORT_5432'='quoted-port-secret'\n",
      key: 'SOWA_HOST_PORT_5432',
      secret: 'quoted-port-secret',
    },
  ];

  for (const { content, key, secret } of cases) {
    const dir = makeTempRoot(t);
    writeFile(dir, '.env', content);
    for (const options of [undefined, { interpolatedVars: ['COMPOSE_PROJECT_NAME'] }]) {
      assert.throws(
        () => scanManagedDotEnv(dir, options),
        (err) => {
          assert.ok(err instanceof SliceError);
          assert.equal(err.code, 'COMPOSE_DOTENV_MANAGED_KEY');
          assert.match(err.message, new RegExp(key));
          assert.equal(err.message.includes(secret), false);
          assert.equal(JSON.stringify(err.details ?? {}).includes(secret), false);
          return true;
        },
      );
    }
  }
});

test('scanManagedDotEnv reports all forbidden keys and never values', (t) => {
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
    () => scanManagedDotEnv(dir, { interpolatedVars: ['COMPOSE_PROJECT_NAME'] }),
    (err) => {
      assert.ok(err instanceof SliceError);
      assert.equal(err.code, 'COMPOSE_DOTENV_MANAGED_KEY');
      for (const key of ['COMPOSE_PROJECT_NAME', 'SOWA_HOST_PORT_5432']) {
        assert.match(err.message, new RegExp(key));
      }
      assert.equal(/LOOPBACK_IP/.test(err.message), false);
      assert.deepEqual(err.details.keys, ['COMPOSE_PROJECT_NAME', 'SOWA_HOST_PORT_5432']);
      for (const value of ['value-one', 'value-two', 'value-three', 'value-four']) {
        assert.equal(err.message.includes(value), false);
        assert.equal(JSON.stringify(err.details ?? {}).includes(value), false);
      }
      return true;
    },
  );
});

test('validateCompose and deriveCompose report image and build metadata in file order', (t) => {
  const root = makeTempRoot(t);
  writeCompose(root, 'docker-compose.yml', [
    'services:',
    '  plain:',
    '    image: postgres:16',
    '  quoted:',
    '    image: "nginx:1.27"',
    '  dynamic:',
    '    image: "${APP_IMAGE}"',
    '  escaped:',
    '    image: app:$$TAG',
    '  flow:',
    '    image: { name: app }',
    '  block:',
    '    image: |',
    '      echo app',
    '  nested:',
    '    image:',
    '      name: app',
    '  no-image:',
    '    command: echo hi',
    '  build-scalar:',
    '    image: app:1.0',
    '    build: .',
    '  build-flow:',
    '    build: { context: . }',
    '  build-nested:',
    '    build:',
    '      context: .',
  ]);
  const expected = [
    { name: 'plain', image: { kind: 'literal', value: 'postgres:16' }, hasBuild: false },
    { name: 'quoted', image: { kind: 'literal', value: 'nginx:1.27' }, hasBuild: false },
    { name: 'dynamic', image: { kind: 'dynamic', value: '${APP_IMAGE}' }, hasBuild: false },
    { name: 'escaped', image: { kind: 'dynamic', value: 'app:$$TAG' }, hasBuild: false },
    { name: 'flow', image: { kind: 'unsupported', value: '{ name: app }' }, hasBuild: false },
    { name: 'block', image: { kind: 'unsupported', value: '|' }, hasBuild: false },
    { name: 'nested', image: { kind: 'unsupported', value: '' }, hasBuild: false },
    { name: 'no-image', image: null, hasBuild: false },
    { name: 'build-scalar', image: { kind: 'literal', value: 'app:1.0' }, hasBuild: true },
    { name: 'build-flow', image: null, hasBuild: true },
    { name: 'build-nested', image: null, hasBuild: true },
  ];

  const validated = validateCompose({ root, composeFile: 'docker-compose.yml' });
  assert.deepEqual(validated.services, expected);
  const derived = deriveCompose({
    root,
    composeFile: 'docker-compose.yml',
    projectName: 'proj',
  });
  assert.deepEqual(derived.services, expected);
});

test('deriveCompose preserves image and build lines verbatim and deterministically', (t) => {
  const root = makeTempRoot(t);
  writeCompose(root, 'docker-compose.yml', [
    'services:',
    '  app:',
    '    image: app:latest',
    '    build:',
    '      context: .',
    '      dockerfile: Dockerfile',
    '    ports:',
    '      - "8234:8080"',
  ]);

  const first = deriveCompose({
    root,
    composeFile: 'docker-compose.yml',
    projectName: 'proj',
  });
  const second = deriveCompose({
    root,
    composeFile: 'docker-compose.yml',
    projectName: 'proj',
  });

  const expectedContent = [
    '# Generated by SOWA; do not edit.',
    'services:',
    '  app:',
    '    image: app:latest',
    '    build:',
    '      context: .',
    '      dockerfile: Dockerfile',
    '    ports:',
    '      - "127.0.0.1:${SOWA_HOST_PORT_8234:?SOWA host port 8234}:8080"',
    '',
  ].join('\n');
  assert.equal(first.content, expectedContent);
  assert.equal(second.content, expectedContent);
  assert.equal(first.requiresDerivation, true);
  assert.equal(second.requiresDerivation, true);
  assert.deepEqual(first.services, [
    { name: 'app', image: { kind: 'literal', value: 'app:latest' }, hasBuild: true },
  ]);
  assert.deepEqual(second.services, first.services);
});

test('analyzeComposeServices reads original and derived paths and keeps error codes', (t) => {
  const root = makeTempRoot(t);
  writeCompose(root, 'docker-compose.yml', [
    'services:',
    '  app:',
    '    image: alpine:3',
  ]);

  const original = analyzeComposeServices({ root, composeFile: 'docker-compose.yml' });
  assert.deepEqual(Object.keys(original), ['services']);
  assert.deepEqual(original, {
    services: [{ name: 'app', image: { kind: 'literal', value: 'alpine:3' }, hasBuild: false }],
  });

  writeCompose(root, path.join('infra', '.sowa-compose.generated.yml'), [
    'services:',
    '  db:',
    '    image: "postgres:16"',
    '    build: .',
  ]);
  const derived = analyzeComposeServices({
    root,
    composeFile: 'infra/.sowa-compose.generated.yml',
  });
  assert.deepEqual(derived, {
    services: [
      { name: 'db', image: { kind: 'literal', value: 'postgres:16' }, hasBuild: true },
    ],
  });
  if (process.platform === 'win32') {
    assert.deepEqual(
      analyzeComposeServices({
        root,
        composeFile: 'infra/.SOWA-COMPOSE.GENERATED.YML',
      }),
      derived,
    );
  }

  expectSliceError(
    () => analyzeComposeServices({ root, composeFile: 'missing.yml' }),
    'COMPOSE_FILE_MISSING',
  );
  expectSliceError(
    () => analyzeComposeServices({ root: '', composeFile: 'docker-compose.yml' }),
    'COMPOSE_INVALID_ARGS',
  );
  expectSliceError(
    () => analyzeComposeServices({ root, composeFile: '../x.yml' }),
    'COMPOSE_PATH_INVALID',
  );

  writeCompose(root, 'anchor.yml', ['services:', '  app:', '    image: &img alpine']);
  writeCompose(root, 'tabs.yml', 'services:\n\tapp:\n\t\timage: alpine\n');
  expectSliceError(
    () => analyzeComposeServices({ root, composeFile: 'anchor.yml' }),
    'COMPOSE_UNSUPPORTED_SYNTAX',
  );
  expectSliceError(
    () => analyzeComposeServices({ root, composeFile: 'tabs.yml' }),
    'COMPOSE_UNSUPPORTED_SYNTAX',
  );
});

test('evaluateComposeImagePolicy skips hook-configured and digest-pinned images', () => {
  assert.deepEqual(
    evaluateComposeImagePolicy({
      services: [serviceMetadata('app', { kind: 'literal', value: 'app:latest' })],
      hasPreStartHook: true,
      allowMutableImages: false,
    }),
    { warnings: [], violations: [] },
  );

  const pinned = [
    `app@sha256:${'a'.repeat(64)}`,
    `app@sha256:${'aAbB'.repeat(16)}`,
    `app@sha512:${'f'.repeat(128)}`,
    `app@sha512:${'AbCd'.repeat(32)}`,
    `app:latest@sha256:${'0'.repeat(64)}`,
  ];
  for (const value of pinned) {
    for (const allowMutableImages of [false, true]) {
      const result = evaluateComposeImagePolicy({
        services: [serviceMetadata('app', { kind: 'literal', value })],
        hasPreStartHook: false,
        allowMutableImages,
      });
      assert.deepEqual(result, { warnings: [], violations: [] }, value);
    }
  }
});

test('evaluateComposeImagePolicy classifies fail-closed literals and opt-in downgrade', () => {
  const cases = [
    [`app@sha256:${'a'.repeat(63)}`, 'unclassifiable', 'unclassifiable image expression'],
    [`app@sha256:${'a'.repeat(64)}junk`, 'unclassifiable', 'unclassifiable image expression'],
    ['app:16@sha256:bad', 'unclassifiable', 'unclassifiable image expression'],
    [`app@sha512:${'a'.repeat(127)}`, 'unclassifiable', 'unclassifiable image expression'],
    [`app@sha256:${'g'.repeat(64)}`, 'unclassifiable', 'unclassifiable image expression'],
    ['app', 'untagged', 'untagged image (implicit latest)'],
    ['registry:5000/app', 'untagged', 'untagged image (implicit latest)'],
    ['app:', 'unclassifiable', 'unclassifiable image expression'],
    ['app:1:2', 'unclassifiable', 'unclassifiable image expression'],
    [' app:1', 'unclassifiable', 'unclassifiable image expression'],
    ['app:1 ', 'unclassifiable', 'unclassifiable image expression'],
    ['app\t:1', 'unclassifiable', 'unclassifiable image expression'],
    ['', 'unclassifiable', 'unclassifiable image expression'],
    ['   ', 'unclassifiable', 'unclassifiable image expression'],
    ['app:$TAG', 'unclassifiable', 'unclassifiable image expression'],
    ['app:$$TAG', 'unclassifiable', 'unclassifiable image expression'],
  ];

  for (const [value, kind, reason] of cases) {
    const services = [serviceMetadata('app', { kind: 'literal', value })];
    const strict = evaluateComposeImagePolicy({
      services,
      hasPreStartHook: false,
      allowMutableImages: false,
    });
    assert.deepEqual(
      strict,
      { warnings: [], violations: [policyEntry('app', value, kind, reason)] },
      value,
    );
    const optedIn = evaluateComposeImagePolicy({
      services,
      hasPreStartHook: false,
      allowMutableImages: true,
    });
    assert.deepEqual(
      optedIn,
      { warnings: [policyEntry('app', value, kind, reason)], violations: [] },
      value,
    );
  }
});

test('evaluateComposeImagePolicy warns for other mutable tags regardless of opt-in', () => {
  for (const value of ['postgres:16', 'registry:5000/app:1.2']) {
    for (const allowMutableImages of [false, true]) {
      const result = evaluateComposeImagePolicy({
        services: [serviceMetadata('app', { kind: 'literal', value })],
        hasPreStartHook: false,
        allowMutableImages,
      });
      assert.deepEqual(
        result,
        {
          warnings: [policyEntry('app', value, 'mutable-tag', 'mutable tag')],
          violations: [],
        },
        value,
      );
    }
  }
});

test('evaluateComposeImagePolicy fails closed for dynamic and unsupported metadata', () => {
  const cases = [
    [{ kind: 'dynamic', value: '${APP_IMAGE}' }, '${APP_IMAGE}'],
    [{ kind: 'dynamic', value: 'app:$$TAG' }, 'app:$$TAG'],
    [{ kind: 'unsupported', value: '{ name: app }' }, '{ name: app }'],
    [{ kind: 'unsupported', value: '|' }, '|'],
    [{ kind: 'unsupported', value: '' }, ''],
  ];
  for (const [image, value] of cases) {
    const services = [serviceMetadata('app', image)];
    const strict = evaluateComposeImagePolicy({
      services,
      hasPreStartHook: false,
      allowMutableImages: false,
    });
    assert.deepEqual(strict, {
      warnings: [],
      violations: [policyEntry('app', value, 'unclassifiable', 'unclassifiable image expression')],
    });
    const optedIn = evaluateComposeImagePolicy({
      services,
      hasPreStartHook: false,
      allowMutableImages: true,
    });
    assert.deepEqual(optedIn, {
      warnings: [policyEntry('app', value, 'unclassifiable', 'unclassifiable image expression')],
      violations: [],
    });
  }
});

test('evaluateComposeImagePolicy preserves order, skips missing images, and emits exact entries', () => {
  const result = evaluateComposeImagePolicy({
    services: [
      serviceMetadata('skipped', null),
      serviceMetadata('two', { kind: 'literal', value: 'postgres:16' }),
      {
        name: 'three',
        image: { kind: 'literal', value: `app@sha256:${'a'.repeat(64)}` },
        hasBuild: true,
      },
      { name: 'four', image: { kind: 'literal', value: 'app:latest' }, hasBuild: true },
      serviceMetadata('five', { kind: 'dynamic', value: '${IMG}' }),
      serviceMetadata('six', { kind: 'unsupported', value: '|' }),
    ],
    hasPreStartHook: false,
    allowMutableImages: false,
  });

  assert.deepEqual(result, {
    warnings: [policyEntry('two', 'postgres:16', 'mutable-tag', 'mutable tag')],
    violations: [
      policyEntry('four', 'app:latest', 'latest', 'latest tag'),
      policyEntry('five', '${IMG}', 'unclassifiable', 'unclassifiable image expression'),
      policyEntry('six', '|', 'unclassifiable', 'unclassifiable image expression'),
    ],
  });
  for (const entry of [...result.warnings, ...result.violations]) {
    assert.deepEqual(Object.keys(entry), ['service', 'image', 'kind', 'reason']);
  }
});

test('evaluateComposeImagePolicy rejects missing or non-array services', () => {
  expectSliceError(() => evaluateComposeImagePolicy(), 'COMPOSE_INVALID_ARGS', /services array/);
  expectSliceError(() => evaluateComposeImagePolicy({}), 'COMPOSE_INVALID_ARGS', /services array/);
  expectSliceError(
    () => evaluateComposeImagePolicy({ services: 'app', hasPreStartHook: true }),
    'COMPOSE_INVALID_ARGS',
    /services array/,
  );
});
