import fs from 'node:fs';
import path from 'node:path';

const isNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0;

const describeError = (value) => {
  if (value instanceof Error) return value.message;
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    if (typeof value.message === 'string') return value.message;
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
};

const validateAbsoluteDirectory = (value, label) => {
  if (!isNonEmptyString(value)) {
    throw new Error(`${label} must be a non-empty absolute directory path`);
  }
  if (value.includes('\0')) {
    throw new Error(`${label} must not contain NUL bytes`);
  }
  if (!path.isAbsolute(value)) {
    throw new Error(`${label} must be an absolute path: "${value}"`);
  }

  const resolved = path.resolve(value);
  let stats;
  try {
    stats = fs.statSync(resolved);
  } catch (err) {
    throw new Error(
      `${label} does not exist or is not a directory: "${resolved}" (${err.message})`,
    );
  }
  if (!stats.isDirectory()) {
    throw new Error(`${label} is not a directory: "${resolved}"`);
  }
  return resolved;
};

export function resolveRepositoryRoot(startDir) {
  const start = validateAbsoluteDirectory(startDir, 'Repository start directory');

  let current = start;
  while (true) {
    const gitPath = path.join(current, '.git');
    let gitStats = null;
    try {
      gitStats = fs.statSync(gitPath);
    } catch {
      gitStats = null;
    }
    if (gitStats && (gitStats.isDirectory() || gitStats.isFile())) {
      return current;
    }

    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  current = start;
  while (true) {
    const configPath = path.join(current, '.sowa', 'config.json');
    let configStats = null;
    try {
      configStats = fs.statSync(configPath);
    } catch {
      configStats = null;
    }
    if (configStats && configStats.isFile()) {
      return current;
    }

    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  return start;
}

export async function resolveSessionDirectory(ctx, sessionID) {
  if (!isNonEmptyString(sessionID)) {
    throw new Error('Session lookup requires a non-empty sessionID');
  }

  const sessionApi = ctx?.session;
  const getSession = sessionApi?.get;
  if (typeof getSession !== 'function') {
    throw new Error('Session lookup requires ctx.session.get');
  }

  let response;
  try {
    response = await getSession.call(sessionApi, { sessionID });
  } catch (err) {
    throw new Error(`Failed to look up session "${sessionID}": ${describeError(err)}`);
  }

  if (!response || typeof response !== 'object' || Array.isArray(response)) {
    throw new Error(`Session lookup for "${sessionID}" returned no usable record`);
  }
  if (response.error !== undefined && response.error !== null) {
    throw new Error(
      `Session lookup for "${sessionID}" failed: ${describeError(response.error)}`,
    );
  }
  if (response.ok === false) {
    throw new Error(
      `Session lookup for "${sessionID}" failed: ${
        response.error != null ? describeError(response.error) : 'response not ok'
      }`,
    );
  }
  if (response.response && response.response.ok === false) {
    throw new Error(
      `Session lookup for "${sessionID}" failed: ${
        response.response.error != null
          ? describeError(response.response.error)
          : 'response not ok'
      }`,
    );
  }

  const session = 'data' in response ? response.data : response;
  if (!session || typeof session !== 'object' || Array.isArray(session)) {
    throw new Error(`Session lookup for "${sessionID}" returned no usable session record`);
  }
  if (session.id !== undefined && session.id !== null && session.id !== sessionID) {
    throw new Error(
      `Session lookup returned session "${session.id}" for requested "${sessionID}"`,
    );
  }

  const location = session.location;
  if (!location || typeof location !== 'object' || Array.isArray(location)) {
    throw new Error(`Session "${sessionID}" is missing location.directory`);
  }

  return validateAbsoluteDirectory(
    location.directory,
    `Session "${sessionID}" location.directory`,
  );
}

export function resolveEventDirectory(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    throw new Error('Event is missing location.directory');
  }
  const location = event.location;
  if (!location || typeof location !== 'object' || Array.isArray(location)) {
    throw new Error('Event is missing location.directory');
  }
  return validateAbsoluteDirectory(location.directory, 'Event location.directory');
}
