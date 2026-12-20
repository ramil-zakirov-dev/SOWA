import fs from 'node:fs';
import path from 'node:path';
import { SliceError } from './errors.mjs';

const HOST_PORT_TOKEN = /^\$\{SOWA_HOST_PORT_([1-9][0-9]{0,4}):\?[^}\r\n]*\}$/;
const FORBIDDEN_COMPOSE_KEYS = /^\s*(extends|include)\s*:/;
const DOTENV_KEY =
  /^\s*(?:export\s+)?(?:"([A-Za-z_][A-Za-z0-9_]*)"|'([A-Za-z_][A-Za-z0-9_]*)'|([A-Za-z_][A-Za-z0-9_]*))\s*=/;

const stripYamlComment = (line) => {
  let quote = null;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];

    if (quote === "'") {
      if (ch === "'") {
        if (line[i + 1] === "'") {
          i += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }

    if (quote === '"') {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }

    if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }

  return line;
};

const invalidToken = (composeFile, lineNumber, reason) =>
  new SliceError(
    `Compose file "${composeFile}" line ${lineNumber}: ${reason}; expected exact tokens of the form \${SOWA_HOST_PORT_<port>:?<message>} with TCP logical ports 1..65535`,
    { code: 'COMPOSE_INVALID_TOKEN', details: { line: lineNumber } },
  );

const scanLineTokens = (line, composeFile, lineNumber) => {
  const ports = [];
  const validRanges = [];
  let cursor = 0;

  while (cursor < line.length) {
    const start = line.indexOf('${', cursor);
    if (start === -1) break;
    const escaped = start > 0 && line[start - 1] === '$';
    const end = line.indexOf('}', start + 2);

    if (end === -1) {
      if (line.slice(start).includes('SOWA_HOST_PORT')) {
        throw invalidToken(composeFile, lineNumber, 'unterminated SOWA host-port token');
      }
      cursor = start + 2;
      continue;
    }

    const expr = line.slice(start, end + 1);
    if (expr.includes('SOWA_HOST_PORT')) {
      if (escaped) {
        throw invalidToken(composeFile, lineNumber, '"$$" escaping is not allowed for SOWA host-port tokens');
      }
      const match = expr.match(HOST_PORT_TOKEN);
      if (!match) {
        throw invalidToken(composeFile, lineNumber, `malformed SOWA host-port token "${expr}"`);
      }
      const port = Number(match[1]);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new SliceError(
          `Compose file "${composeFile}" line ${lineNumber}: logical port ${port} is outside 1..65535`,
          { code: 'COMPOSE_PORT_RANGE', details: { line: lineNumber, port } },
        );
      }
      ports.push(port);
      validRanges.push([start, end + 1]);
    }

    cursor = end + 1;
  }

  let pos = 0;
  while ((pos = line.indexOf('SOWA_HOST_PORT', pos)) !== -1) {
    const insideValidToken = validRanges.some(([start, end]) => pos >= start && pos < end);
    if (!insideValidToken) {
      throw invalidToken(composeFile, lineNumber, 'unbraced or malformed SOWA_HOST_PORT reference');
    }
    pos += 1;
  }

  return ports;
};

export function validateCompose({ root, composeFile } = {}) {
  if (typeof root !== 'string' || root.trim().length === 0) {
    throw new SliceError('validateCompose requires a repository root path', {
      code: 'COMPOSE_INVALID_ARGS',
    });
  }
  if (
    typeof composeFile !== 'string' ||
    composeFile.trim().length === 0 ||
    composeFile.includes('\0')
  ) {
    throw new SliceError('validateCompose requires a non-empty compose file path', {
      code: 'COMPOSE_PATH_INVALID',
    });
  }
  if (path.isAbsolute(composeFile) || path.win32.isAbsolute(composeFile)) {
    throw new SliceError(
      `Compose file "${composeFile}" must be a repo-relative path inside the project root`,
      { code: 'COMPOSE_PATH_INVALID' },
    );
  }

  const rootAbs = path.resolve(root);
  const composeAbs = path.resolve(rootAbs, composeFile);
  const rel = path.relative(rootAbs, composeAbs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new SliceError(
      `Compose file "${composeFile}" escapes the project root`,
      { code: 'COMPOSE_PATH_INVALID' },
    );
  }

  let stat;
  try {
    stat = fs.statSync(composeAbs);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw new SliceError(`Compose file "${composeFile}" is missing at "${composeAbs}"`, {
        code: 'COMPOSE_FILE_MISSING',
        details: { path: composeAbs },
      });
    }
    throw new SliceError(
      `Failed to access compose file "${composeAbs}": ${err.message}`,
      { code: 'COMPOSE_READ_FAILED', details: { path: composeAbs } },
    );
  }
  if (!stat.isFile()) {
    throw new SliceError(`Compose file "${composeAbs}" is not a regular file`, {
      code: 'COMPOSE_FILE_MISSING',
      details: { path: composeAbs },
    });
  }

  let rootReal;
  let composeReal;
  try {
    rootReal = fs.realpathSync(rootAbs);
    composeReal = fs.realpathSync(composeAbs);
  } catch (err) {
    throw new SliceError(
      `Failed to resolve compose file "${composeAbs}": ${err.message}`,
      { code: 'COMPOSE_READ_FAILED', details: { path: composeAbs } },
    );
  }
  const relReal = path.relative(rootReal, composeReal);
  if (!relReal || relReal.startsWith('..') || path.isAbsolute(relReal)) {
    throw new SliceError(
      `Compose file "${composeFile}" resolves outside the project root`,
      { code: 'COMPOSE_PATH_INVALID' },
    );
  }

  let text;
  try {
    text = fs.readFileSync(composeAbs, 'utf8');
  } catch (err) {
    throw new SliceError(
      `Failed to read compose file "${composeAbs}": ${err.message}`,
      { code: 'COMPOSE_READ_FAILED', details: { path: composeAbs } },
    );
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);

  const logicalPorts = new Set();
  const lines = text.split(/\r\n|\n|\r/);

  for (let index = 0; index < lines.length; index += 1) {
    const lineNumber = index + 1;
    const line = stripYamlComment(lines[index]);
    if (!line.trim()) continue;

    const forbiddenKey = line.match(FORBIDDEN_COMPOSE_KEYS);
    if (forbiddenKey) {
      throw new SliceError(
        `Compose file "${composeFile}" line ${lineNumber}: "${forbiddenKey[1]}:" is not allowed; compose must be a single self-contained file`,
        {
          code: 'COMPOSE_UNSUPPORTED_KEY',
          details: { line: lineNumber, key: forbiddenKey[1] },
        },
      );
    }

    if (line.includes('LOOPBACK_IP')) {
      throw new SliceError(
        `Compose file "${composeFile}" line ${lineNumber} references reserved variable LOOPBACK_IP outside a comment`,
        { code: 'COMPOSE_LOOPBACK_IP', details: { line: lineNumber } },
      );
    }

    const linePorts = scanLineTokens(line, composeFile, lineNumber);
    if (linePorts.length > 0) {
      if (/\budp\b/i.test(line)) {
        throw new SliceError(
          `Compose file "${composeFile}" line ${lineNumber}: UDP ports are not supported for SOWA host-port tokens`,
          { code: 'COMPOSE_UDP_UNSUPPORTED', details: { line: lineNumber } },
        );
      }
      for (const port of linePorts) logicalPorts.add(port);
    }
  }

  return {
    logicalPorts: [...logicalPorts].sort((a, b) => a - b),
    composeAbs,
    baseDir: path.dirname(composeAbs),
  };
}

export function scanManagedDotEnv(baseDir) {
  if (typeof baseDir !== 'string' || baseDir.trim().length === 0) {
    throw new SliceError('scanManagedDotEnv requires a base directory path', {
      code: 'COMPOSE_INVALID_ARGS',
    });
  }

  const envPath = path.join(baseDir, '.env');
  let text;
  try {
    text = fs.readFileSync(envPath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    throw new SliceError(
      `Failed to read compose environment file "${envPath}": ${err.message}`,
      { code: 'COMPOSE_DOTENV_READ_FAILED', details: { path: envPath } },
    );
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);

  const keys = [];
  const seen = new Set();
  const forbidden = [];

  for (const line of text.split(/\r\n|\n|\r/)) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    const match = line.match(DOTENV_KEY);
    if (!match) continue;
    const key = match[1] || match[2] || match[3];

    if (!seen.has(key)) {
      seen.add(key);
      keys.push(key);
    }

    if (
      (key === 'LOOPBACK_IP' ||
        key === 'COMPOSE_PROJECT_NAME' ||
        key.startsWith('SOWA_HOST_PORT_')) &&
      !forbidden.includes(key)
    ) {
      forbidden.push(key);
    }
  }

  if (forbidden.length > 0) {
    throw new SliceError(
      `Compose environment file "${envPath}" defines reserved key(s): ${forbidden.join(', ')}`,
      {
        code: 'COMPOSE_DOTENV_MANAGED_KEY',
        details: { path: envPath, keys: forbidden },
      },
    );
  }

  return keys;
}
