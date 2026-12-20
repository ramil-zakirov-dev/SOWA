import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { HELPER_VERSION } from '../../scripts/slice/portproxy.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const portproxyDir = path.join(repoRoot, 'scripts', 'portproxy');
const helperPath = path.join(portproxyDir, 'helper.ps1');
const installPath = path.join(portproxyDir, 'install.ps1');
const uninstallPath = path.join(portproxyDir, 'uninstall.ps1');
const versionPath = path.join(portproxyDir, 'version.json');

const hasPowerShell =
  spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], {
    encoding: 'utf8',
    timeout: 15000,
  }).status === 0;

const psTest = (name, fn) =>
  test(name, hasPowerShell ? {} : { skip: 'powershell.exe is not available' }, fn);

const makeTempDir = (t, prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const rule = (listenAddress, listenPort, connectPort, overrides = {}) => ({
  listenAddress,
  listenPort,
  connectAddress: '127.0.0.1',
  connectPort,
  ...overrides,
});

const endpointKey = (r) => `${r.listenAddress}:${r.listenPort}`;

const sortedRules = (rules) =>
  rules
    .map((r) => ({
      listenAddress: r.listenAddress,
      listenPort: r.listenPort,
      connectAddress: r.connectAddress,
      connectPort: r.connectPort,
    }))
    .sort((a, b) => endpointKey(a).localeCompare(endpointKey(b)));

const fakeNetshSource = `
import fs from 'node:fs';

const stateFile = process.env.FAKE_NETSH_STATE;
const logFile = process.env.FAKE_NETSH_LOG;
const args = process.argv.slice(2);

const readState = () => {
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    return { rules: Array.isArray(parsed.rules) ? parsed.rules : [] };
  } catch {
    return { rules: [] };
  }
};

const writeState = (state) => {
  const temp = stateFile + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(state, null, 2) + '\\n', 'utf8');
  fs.renameSync(temp, stateFile);
};

const finish = (code, out = '', err = '') => {
  if (out) process.stdout.write(out);
  if (err) process.stderr.write(err);
  if (logFile) fs.appendFileSync(logFile, JSON.stringify({ args, exitCode: code }) + '\\n', 'utf8');
  process.exitCode = code;
};

const main = () => {
  const lower = args.map((arg) => arg.toLowerCase());
  if (lower[0] !== 'interface' || lower[1] !== 'portproxy') {
    finish(1, '', 'fake netsh: unsupported command\\n');
    return;
  }
  const action = lower[2];
  const protocol = lower[3];
  const options = {};
  for (const part of args.slice(4)) {
    const index = part.indexOf('=');
    if (index > 0) options[part.slice(0, index).toLowerCase()] = part.slice(index + 1);
  }
  const state = readState();
  const keyOf = (r) => r.listenAddress + ':' + r.listenPort;

  if (action === 'show' && protocol === 'v4tov4') {
    if (process.env.FAKE_NETSH_FAIL_SHOW === '1') {
      finish(1, '', 'fake show failure\\n');
      return;
    }
    let out =
      'Listen on ipv4:             Connect to ipv4:\\n\\n' +
      'Address         Port        Address         Port\\n' +
      '--------------- ----------  --------------- ----------\\n';
    for (const r of state.rules) {
      out +=
        String(r.listenAddress).padEnd(16) +
        String(r.listenPort).padEnd(12) +
        String(r.connectAddress).padEnd(16) +
        String(r.connectPort) +
        '\\n';
    }
    finish(0, out);
    return;
  }

  if (action === 'add' && protocol === 'v4tov4') {
    const rule = {
      listenAddress: options.listenaddress,
      listenPort: Number(options.listenport),
      connectAddress: options.connectaddress,
      connectPort: Number(options.connectport),
    };
    const key = keyOf(rule);
    if (process.env.FAKE_NETSH_FAIL_ADD === key || process.env.FAKE_NETSH_FAIL_ADD === '*') {
      finish(1, '', 'fake add failure\\n');
      return;
    }
    state.rules = state.rules.filter((r) => keyOf(r) !== key);
    state.rules.push(rule);
    writeState(state);
    finish(0);
    return;
  }

  if (action === 'delete' && protocol === 'v4tov4') {
    const key = options.listenaddress + ':' + options.listenport;
    if (
      process.env.FAKE_NETSH_FAIL_DELETE === key ||
      process.env.FAKE_NETSH_FAIL_DELETE === '*'
    ) {
      finish(1, '', 'fake delete failure\\n');
      return;
    }
    const before = state.rules.length;
    state.rules = state.rules.filter((r) => keyOf(r) !== key);
    if (state.rules.length === before) {
      finish(1, '', 'The system cannot find the file specified.\\n');
      return;
    }
    writeState(state);
    finish(0);
    return;
  }

  finish(1, '', 'fake netsh: unsupported action\\n');
};

main();
`;

const writeFakeNetsh = (root) => {
  const dir = path.join(root, 'fake netsh');
  fs.mkdirSync(dir, { recursive: true });
  const scriptPath = path.join(dir, 'fake-netsh.mjs');
  const cmdPath = path.join(dir, 'netsh.cmd');
  const statePath = path.join(dir, 'state.json');
  const logPath = path.join(dir, 'log.jsonl');
  fs.writeFileSync(scriptPath, fakeNetshSource, 'utf8');
  fs.writeFileSync(
    cmdPath,
    `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\nexit /b %ERRORLEVEL%\r\n`,
    'utf8',
  );
  return { cmdPath, statePath, logPath };
};

const createEnv = (t) => {
  const root = makeTempDir(t, 'sowa portproxy helper ');
  const installDir = path.join(root, 'program data', 'SOWA', 'portproxy');
  const desiredDir = path.join(root, 'user local', 'SOWA', 'portproxy', 'owners');
  const resultDir = path.join(root, 'user local', 'SOWA', 'portproxy', 'results');
  const ledgerPath = path.join(installDir, 'ledger.json');
  const configPath = path.join(installDir, 'config.json');
  fs.mkdirSync(installDir, { recursive: true });
  fs.mkdirSync(desiredDir, { recursive: true });
  fs.mkdirSync(resultDir, { recursive: true });
  fs.writeFileSync(
    configPath,
    `${JSON.stringify({ desiredDir, resultDir, ledgerPath, version: HELPER_VERSION }, null, 2)}\n`,
    'utf8',
  );
  const fake = writeFakeNetsh(root);
  return { root, installDir, desiredDir, resultDir, ledgerPath, configPath, fake };
};

const writeDesired = (env, ownerKey, requestId, rules) => {
  const file = path.join(env.desiredDir, `${ownerKey}.json`);
  fs.writeFileSync(file, `${JSON.stringify({ ownerKey, requestId, rules }, null, 2)}\n`, 'utf8');
  return file;
};

const writeDesiredRaw = (env, ownerKey, raw) => {
  const file = path.join(env.desiredDir, `${ownerKey}.json`);
  fs.writeFileSync(file, raw, 'utf8');
  return file;
};

const writeState = (fake, rules) => {
  fs.writeFileSync(fake.statePath, `${JSON.stringify({ rules }, null, 2)}\n`, 'utf8');
};

const readStateRules = (fake) => {
  if (!fs.existsSync(fake.statePath)) return [];
  return JSON.parse(fs.readFileSync(fake.statePath, 'utf8')).rules ?? [];
};

const readLog = (fake) => {
  if (!fs.existsSync(fake.logPath)) return [];
  return fs
    .readFileSync(fake.logPath, 'utf8')
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
};

const readResult = (env, ownerKey) =>
  JSON.parse(fs.readFileSync(path.join(env.resultDir, `${ownerKey}.json`), 'utf8'));

const readLedger = (env) => {
  if (!fs.existsSync(env.ledgerPath)) return null;
  return JSON.parse(fs.readFileSync(env.ledgerPath, 'utf8'));
};

const fakeEnv = (env, overrides = {}) => ({
  ...process.env,
  FAKE_NETSH_STATE: env.fake.statePath,
  FAKE_NETSH_LOG: env.fake.logPath,
  ...overrides,
});

const runHelper = (env, options = {}) =>
  spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      helperPath,
      '-ConfigPath',
      env.configPath,
      '-NetshPath',
      env.fake.cmdPath,
    ],
    {
      encoding: 'utf8',
      env: fakeEnv(env, options.env),
      timeout: 30000,
    },
  );

test('portproxy helper payload version matches HELPER_VERSION and files use LF without BOM', () => {
  const versionBytes = fs.readFileSync(versionPath);
  assert.notEqual(versionBytes[0], 0xef);
  assert.equal(versionBytes.includes(0x0d), false);
  assert.equal(versionBytes[versionBytes.length - 1], 0x0a);
  const versionDoc = JSON.parse(versionBytes.toString('utf8'));
  assert.equal(versionDoc.version, HELPER_VERSION);

  for (const file of [helperPath, installPath, uninstallPath]) {
    const bytes = fs.readFileSync(file);
    assert.notEqual(bytes[0], 0xef, `${path.basename(file)} must not start with a BOM`);
    assert.equal(bytes.includes(0x0d), false, `${path.basename(file)} must use LF line endings`);
    assert.equal(
      bytes[bytes.length - 1],
      0x0a,
      `${path.basename(file)} must end with a newline`,
    );
  }
});

psTest('helper, installer, and uninstaller PowerShell scripts parse without syntax errors', (t) => {
  for (const file of [helperPath, installPath, uninstallPath]) {
    const dir = makeTempDir(t, 'sowa ps parse ');
    const runner = path.join(dir, 'parse.ps1');
    const safePath = file.replace(/'/g, "''");
    fs.writeFileSync(
      runner,
      [
        '$tokens = $null',
        '$errors = $null',
        `[void][System.Management.Automation.Language.Parser]::ParseFile('${safePath}', [ref]$tokens, [ref]$errors)`,
        'if ($errors.Count -gt 0) { $errors | ForEach-Object { Write-Output $_.Message }; exit 1 }',
        "Write-Output 'PARSE_OK'",
        '',
      ].join('\n'),
      'utf8',
    );
    const result = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', runner],
      { encoding: 'utf8', timeout: 30000 },
    );
    assert.equal(result.status, 0, `${file}: ${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /PARSE_OK/);
  }
});

test('portproxy scripts declare required task name, protected paths, and elevation checks', () => {
  const helperText = fs.readFileSync(helperPath, 'utf8');
  assert.match(helperText, /\$ConfigPath/);
  assert.match(helperText, /C:\\ProgramData\\SOWA\\portproxy\\config\.json/);
  assert.match(helperText, /\$NetshPath/);
  assert.match(helperText, /netsh\.exe/);
  assert.match(helperText, /Mutex/);
  assert.match(helperText, /desiredDir/);
  assert.match(helperText, /resultDir/);
  assert.match(helperText, /ledgerPath/);
  assert.match(helperText, /show/);
  assert.match(helperText, /add/);
  assert.match(helperText, /delete/);
  assert.match(helperText, /v4tov4/);

  const installText = fs.readFileSync(installPath, 'utf8');
  assert.match(installText, /SOWA-PortProxy-Sync/);
  assert.match(installText, /C:\\ProgramData\\SOWA\\portproxy/);
  assert.match(installText, /helper\.ps1/);
  assert.match(installText, /version\.json/);
  assert.match(installText, /config\.json/);
  assert.match(installText, /ledger\.json/);
  assert.match(installText, /LOCALAPPDATA/);
  assert.match(installText, /owners/);
  assert.match(installText, /results/);
  assert.match(installText, /SYSTEM/);
  assert.match(installText, /Highest/);
  assert.match(installText, /Administrator/);
  assert.match(installText, /SetSecurityDescriptor/);

  const uninstallText = fs.readFileSync(uninstallPath, 'utf8');
  assert.match(uninstallText, /SOWA-PortProxy-Sync/);
  assert.match(uninstallText, /C:\\ProgramData\\SOWA\\portproxy/);
  assert.match(uninstallText, /helper\.ps1/);
  assert.match(uninstallText, /version\.json/);
  assert.match(uninstallText, /config\.json/);
  assert.match(uninstallText, /ledger\.json/);
  assert.match(uninstallText, /Remove-OwnedPortproxyRules/);
  assert.match(uninstallText, /Administrator/);
});

psTest('helper merges multiple owners, writes per-owner results, and leaves unowned rules alone', (t) => {
  const env = createEnv(t);
  const ownerA = 'aaaaaaaaaaaaaaaa';
  const ownerB = 'bbbbbbbbbbbbbbbb';
  const rulesA = [rule('127.0.0.2', 5432, 15432), rule('127.0.0.2', 6000, 16000)];
  const rulesB = [rule('127.0.0.3', 5432, 25432)];
  const foreign = rule('127.0.0.9', 9999, 19999);
  writeState(env.fake, [foreign]);
  writeDesired(env, ownerA, 3, rulesA);
  writeDesired(env, ownerB, 7, rulesB);

  const run = runHelper(env);
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);

  assert.deepEqual(readResult(env, ownerA), {
    ownerKey: ownerA,
    requestId: 3,
    ok: true,
    appliedRules: rulesA,
  });
  assert.deepEqual(readResult(env, ownerB), {
    ownerKey: ownerB,
    requestId: 7,
    ok: true,
    appliedRules: rulesB,
  });

  const ledger = readLedger(env);
  assert.equal(ledger.schemaVersion, 1);
  assert.deepEqual(sortedRules(ledger.rules), sortedRules([...rulesA, ...rulesB]));
  assert.deepEqual(
    sortedRules(readStateRules(env.fake)),
    sortedRules([foreign, ...rulesA, ...rulesB]),
  );

  const log = readLog(env.fake);
  assert.ok(log.every((entry) => entry.exitCode === 0));
  const addCalls = log.filter((entry) => entry.args.includes('add'));
  assert.equal(addCalls.length, 3);
  assert.ok(!log.some((entry) => entry.args.includes('delete')));
  assert.ok(!log.some((entry) => JSON.stringify(entry.args).includes('127.0.0.9')));
});

psTest('helper writes ownership ledger before netsh add and reconciles after a failed add', (t) => {
  const env = createEnv(t);
  const ownerKey = 'cccccccccccccccc';
  const first = rule('127.0.0.2', 5432, 15432);
  const failing = rule('127.0.0.3', 8080, 18080);
  writeDesired(env, ownerKey, 1, [first, failing]);

  const failed = runHelper(env, { env: { FAKE_NETSH_FAIL_ADD: '127.0.0.3:8080' } });
  assert.notEqual(failed.status, 0, 'failed add must return a non-zero exit code');
  const result1 = readResult(env, ownerKey);
  assert.equal(result1.ownerKey, ownerKey);
  assert.equal(result1.requestId, 1);
  assert.equal(result1.ok, false);
  assert.match(result1.error, /add/i);
  assert.equal(result1.appliedRules, undefined);

  const ledgerAfterFailure = readLedger(env);
  assert.deepEqual(
    sortedRules(ledgerAfterFailure.rules),
    sortedRules([first, failing]),
    'ledger must own the rule whose netsh add failed',
  );
  assert.deepEqual(sortedRules(readStateRules(env.fake)), sortedRules([first]));

  const reconciled = runHelper(env);
  assert.equal(reconciled.status, 0, `${reconciled.stdout}\n${reconciled.stderr}`);
  assert.deepEqual(readResult(env, ownerKey), {
    ownerKey,
    requestId: 1,
    ok: true,
    appliedRules: [first, failing],
  });
  assert.deepEqual(sortedRules(readStateRules(env.fake)), sortedRules([first, failing]));
  assert.deepEqual(
    sortedRules(readLedger(env).rules),
    sortedRules([first, failing]),
  );
});

psTest('helper removes owned rules no longer desired and never touches unowned or other owners rules', (t) => {
  const env = createEnv(t);
  const ownerA = 'dddddddddddddddd';
  const ownerB = 'eeeeeeeeeeeeeeee';
  const keep = rule('127.0.0.2', 5432, 15432);
  const drop = rule('127.0.0.3', 8080, 18080);
  const otherOwnerRule = rule('127.0.0.4', 6379, 16379);
  const foreign = rule('127.0.0.9', 9999, 19999);
  writeState(env.fake, [foreign]);
  writeDesired(env, ownerA, 1, [keep, drop]);
  writeDesired(env, ownerB, 1, [otherOwnerRule]);
  assert.equal(runHelper(env).status, 0);

  writeDesired(env, ownerA, 2, [keep]);
  const changed = runHelper(env);
  assert.equal(changed.status, 0, `${changed.stdout}\n${changed.stderr}`);
  assert.deepEqual(readResult(env, ownerA), {
    ownerKey: ownerA,
    requestId: 2,
    ok: true,
    appliedRules: [keep],
  });
  assert.deepEqual(
    sortedRules(readStateRules(env.fake)),
    sortedRules([foreign, keep, otherOwnerRule]),
  );
  assert.deepEqual(sortedRules(readLedger(env).rules), sortedRules([keep, otherOwnerRule]));
  const deletes = readLog(env.fake).filter((entry) => entry.args.includes('delete'));
  assert.equal(deletes.length, 1);
  assert.ok(deletes[0].args.includes('listenaddress=127.0.0.3'));
  assert.ok(deletes[0].args.includes('listenport=8080'));

  fs.rmSync(path.join(env.desiredDir, `${ownerB}.json`));
  writeDesired(env, ownerA, 3, []);
  const cleared = runHelper(env);
  assert.equal(cleared.status, 0, `${cleared.stdout}\n${cleared.stderr}`);
  assert.deepEqual(readResult(env, ownerA), {
    ownerKey: ownerA,
    requestId: 3,
    ok: true,
    appliedRules: [],
  });
  assert.deepEqual(sortedRules(readStateRules(env.fake)), sortedRules([foreign]));
  assert.deepEqual(readLedger(env).rules, []);
});

psTest('helper fails closed on an unowned conflicting rule without mutating netsh', (t) => {
  const env = createEnv(t);
  const ownerKey = 'ffffffffffffffff';
  const foreign = rule('127.0.0.3', 8080, 19999);
  const otherForeign = rule('127.0.0.9', 9999, 19999);
  const conflicting = rule('127.0.0.3', 8080, 18080);
  const secondRule = rule('127.0.0.4', 6000, 16000);
  writeState(env.fake, [foreign, otherForeign]);
  writeDesired(env, ownerKey, 4, [conflicting, secondRule]);

  const run = runHelper(env);
  assert.notEqual(run.status, 0);
  const result = readResult(env, ownerKey);
  assert.equal(result.ownerKey, ownerKey);
  assert.equal(result.requestId, 4);
  assert.equal(result.ok, false);
  assert.match(result.error, /unowned|conflict/i);
  assert.equal(result.appliedRules, undefined);

  assert.deepEqual(
    sortedRules(readStateRules(env.fake)),
    sortedRules([foreign, otherForeign]),
  );
  assert.equal(readLedger(env), null);
  const log = readLog(env.fake);
  assert.ok(!log.some((entry) => entry.args.includes('add') || entry.args.includes('delete')));
});

psTest('helper rejects malformed, invalid, and duplicate rules without mutating netsh', async (t) => {
  const cases = [
    {
      name: 'malformed JSON desired document',
      run: (env, ownerKey) => writeDesiredRaw(env, ownerKey, '{"ownerKey": "broken"'),
      expectRequestId: 0,
      pattern: /not valid JSON/i,
    },
    {
      name: 'listen address 127.0.0.1',
      run: (env, ownerKey) => writeDesired(env, ownerKey, 9, [rule('127.0.0.1', 5432, 15432)]),
      expectRequestId: 9,
      pattern: /listenAddress/,
    },
    {
      name: 'listen address out of range',
      run: (env, ownerKey) => writeDesired(env, ownerKey, 9, [rule('127.0.0.256', 5432, 15432)]),
      expectRequestId: 9,
      pattern: /listenAddress/,
    },
    {
      name: 'listen address not loopback',
      run: (env, ownerKey) =>
        writeDesired(env, ownerKey, 9, [rule('secret-listen-host', 5432, 15432)]),
      expectRequestId: 9,
      pattern: /listenAddress/,
      secret: 'secret-listen-host',
    },
    {
      name: 'non-integer listen port',
      run: (env, ownerKey) =>
        writeDesired(env, ownerKey, 9, [
          { listenAddress: '127.0.0.2', listenPort: '5432', connectAddress: '127.0.0.1', connectPort: 15432 },
        ]),
      expectRequestId: 9,
      pattern: /listenPort/,
    },
    {
      name: 'listen port above 65535',
      run: (env, ownerKey) => writeDesired(env, ownerKey, 9, [rule('127.0.0.2', 65536, 15432)]),
      expectRequestId: 9,
      pattern: /listenPort/,
    },
    {
      name: 'fractional connect port',
      run: (env, ownerKey) => writeDesired(env, ownerKey, 9, [rule('127.0.0.2', 5432, 15432.5)]),
      expectRequestId: 9,
      pattern: /connectPort/,
    },
    {
      name: 'connect address not 127.0.0.1',
      run: (env, ownerKey) =>
        writeDesired(env, ownerKey, 9, [
          rule('127.0.0.2', 5432, 15432, { connectAddress: '127.0.0.2' }),
        ]),
      expectRequestId: 9,
      pattern: /connectAddress/,
    },
    {
      name: 'duplicate listen endpoint within owner',
      run: (env, ownerKey) =>
        writeDesired(env, ownerKey, 9, [
          rule('127.0.0.2', 5432, 15432),
          rule('127.0.0.2', 5432, 25432),
        ]),
      expectRequestId: 9,
      pattern: /duplicate/i,
    },
    {
      name: 'missing rule key',
      run: (env, ownerKey) =>
        writeDesired(env, ownerKey, 9, [
          { listenAddress: '127.0.0.2', listenPort: 5432, connectAddress: '127.0.0.1' },
        ]),
      expectRequestId: 9,
      pattern: /connectPort/,
    },
  ];

  for (const item of cases) {
    await t.test(item.name, (st) => {
      const env = createEnv(st);
      const ownerKey = '1111111111111111';
      const foreign = rule('127.0.0.9', 9999, 19999);
      writeState(env.fake, [foreign]);
      item.run(env, ownerKey);

      const run = runHelper(env);
      assert.notEqual(run.status, 0);
      const result = readResult(env, ownerKey);
      assert.equal(result.ownerKey, ownerKey);
      assert.equal(result.requestId, item.expectRequestId);
      assert.equal(result.ok, false);
      assert.match(result.error, item.pattern);
      assert.equal(result.appliedRules, undefined);
      if (item.secret) {
        assert.ok(!result.error.includes(item.secret), 'errors must not echo invalid values');
      }
      assert.deepEqual(readStateRules(env.fake), [foreign]);
      assert.equal(readLedger(env), null);
      const log = readLog(env.fake);
      assert.ok(!log.some((entry) => entry.args.includes('add') || entry.args.includes('delete')));
    });
  }
});

psTest('helper rejects a cross-owner listen endpoint conflict with different targets', (t) => {
  const env = createEnv(t);
  const ownerA = '2222222222222222';
  const ownerB = '3333333333333333';
  const ownerC = '4444444444444444';
  const ruleA = rule('127.0.0.2', 5432, 15432);
  const ruleB = rule('127.0.0.2', 5432, 25432);
  const ruleC = rule('127.0.0.4', 7000, 17000);
  writeState(env.fake, []);
  writeDesired(env, ownerA, 1, [ruleA]);
  writeDesired(env, ownerB, 2, [ruleB]);
  writeDesired(env, ownerC, 3, [ruleC]);

  const run = runHelper(env);
  assert.notEqual(run.status, 0);
  for (const [ownerKey, requestId] of [
    [ownerA, 1],
    [ownerB, 2],
  ]) {
    const result = readResult(env, ownerKey);
    assert.equal(result.ownerKey, ownerKey);
    assert.equal(result.requestId, requestId);
    assert.equal(result.ok, false);
    assert.match(result.error, /conflict/i);
    assert.equal(result.appliedRules, undefined);
  }
  assert.deepEqual(readResult(env, ownerC), {
    ownerKey: ownerC,
    requestId: 3,
    ok: true,
    appliedRules: [ruleC],
  });
  assert.deepEqual(readStateRules(env.fake), [ruleC]);
  assert.deepEqual(readLedger(env).rules, [ruleC]);
});

psTest('helper allows identical listen endpoint and target across owners as one owned rule', (t) => {
  const env = createEnv(t);
  const ownerA = '5555555555555555';
  const ownerB = '6666666666666666';
  const shared = rule('127.0.0.2', 5432, 15432);
  writeState(env.fake, []);
  writeDesired(env, ownerA, 1, [shared]);
  writeDesired(env, ownerB, 2, [shared]);

  const run = runHelper(env);
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
  assert.deepEqual(readResult(env, ownerA), {
    ownerKey: ownerA,
    requestId: 1,
    ok: true,
    appliedRules: [shared],
  });
  assert.deepEqual(readResult(env, ownerB), {
    ownerKey: ownerB,
    requestId: 2,
    ok: true,
    appliedRules: [shared],
  });
  assert.deepEqual(readStateRules(env.fake), [shared]);
  assert.deepEqual(readLedger(env).rules, [shared]);
});

psTest('uninstaller rule cleanup keeps the ledger on delete failure and clears it on success', (t) => {
  const env = createEnv(t);
  const keep = rule('127.0.0.2', 5432, 15432);
  const drop = rule('127.0.0.3', 8080, 18080);
  writeState(env.fake, [keep, drop]);
  fs.writeFileSync(
    env.ledgerPath,
    `${JSON.stringify({ schemaVersion: 1, rules: [keep, drop] }, null, 2)}\n`,
    'utf8',
  );

  const runnerDir = makeTempDir(t, 'sowa ps uninstall ');
  const runner = path.join(runnerDir, 'run cleanup.ps1');
  const safeHelper = helperPath.replace(/'/g, "''");
  const safeLedger = env.ledgerPath.replace(/'/g, "''");
  const safeNetsh = env.fake.cmdPath.replace(/'/g, "''");
  fs.writeFileSync(
    runner,
    [
      `. '${safeHelper}'`,
      `$result = Remove-OwnedPortproxyRules -LedgerPath '${safeLedger}' -NetshPath '${safeNetsh}'`,
      '$result | ConvertTo-Json -Compress -Depth 5',
      '',
    ].join('\n'),
    'utf8',
  );

  const failedRun = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', runner],
    {
      encoding: 'utf8',
      env: fakeEnv(env, { FAKE_NETSH_FAIL_DELETE: '127.0.0.3:8080' }),
      timeout: 30000,
    },
  );
  assert.equal(failedRun.status, 0, `${failedRun.stdout}\n${failedRun.stderr}`);
  const failed = JSON.parse(failedRun.stdout.trim());
  assert.equal(failed.Ok, false);
  assert.equal(failed.Remaining, 1);
  assert.match(failed.Error, /127\.0\.0\.3/);
  assert.ok(fs.existsSync(env.ledgerPath));
  assert.deepEqual(readLedger(env).rules, [drop]);
  assert.deepEqual(readStateRules(env.fake), [drop]);

  const okRun = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', runner],
    {
      encoding: 'utf8',
      env: fakeEnv(env),
      timeout: 30000,
    },
  );
  assert.equal(okRun.status, 0, `${okRun.stdout}\n${okRun.stderr}`);
  const ok = JSON.parse(okRun.stdout.trim());
  assert.equal(ok.Ok, true);
  assert.equal(ok.Remaining, 0);
  assert.deepEqual(readLedger(env).rules, []);
  assert.deepEqual(readStateRules(env.fake), []);
});
