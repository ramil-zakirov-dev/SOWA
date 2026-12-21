import { DEFAULT_COMPACTION, DEFAULT_EXECUTION, loadSowaConfig } from '../config.mjs';
import { resolveRepositoryRoot } from './root.mjs';

export const DEFAULT_POLICY = Object.freeze({
  mode: DEFAULT_COMPACTION.mode,
  method: DEFAULT_COMPACTION.method,
  autoStart: DEFAULT_EXECUTION.autoStart,
});

const manualPolicy = () => ({
  mode: DEFAULT_POLICY.mode,
  method: DEFAULT_POLICY.method,
  autoStart: DEFAULT_POLICY.autoStart,
});

const warn = (logger, message, err) => {
  let detail = '';
  try {
    detail = err instanceof Error ? err.message : err === undefined ? '' : String(err);
  } catch {
    detail = 'unprintable error';
  }
  const line = detail ? `${message}: ${detail}` : message;
  try {
    if (logger && typeof logger.warn === 'function') {
      logger.warn(line);
    } else {
      console.warn(line);
    }
  } catch {
    // Warning logging must never break policy resolution.
  }
};

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export function policyFromConfig(config) {
  const compaction = isPlainObject(config) && isPlainObject(config.compaction) ? config.compaction : {};
  const execution = isPlainObject(config) && isPlainObject(config.execution) ? config.execution : {};

  const mode =
    compaction.mode === 'auto' || compaction.mode === 'off' || compaction.mode === 'manual'
      ? compaction.mode
      : DEFAULT_POLICY.mode;
  const method = compaction.method === 'host' ? compaction.method : DEFAULT_POLICY.method;
  const autoStart = mode === 'auto' && execution.autoStart === true;

  return { mode, method, autoStart };
}

export function resolvePolicyForDirectory(directory, options = {}) {
  const logger = options?.logger ?? console;

  let root;
  try {
    root = resolveRepositoryRoot(directory);
  } catch (err) {
    warn(
      logger,
      `[sowa] failed to resolve repository root for "${directory}"; falling back to manual compaction policy`,
      err,
    );
    return { root: null, policy: manualPolicy(), fallback: true };
  }

  let config;
  try {
    config = loadSowaConfig(root);
  } catch (err) {
    warn(
      logger,
      `[sowa] failed to load configuration from "${root}"; falling back to manual compaction policy`,
      err,
    );
    return { root, policy: manualPolicy(), fallback: true };
  }

  try {
    return { root, policy: policyFromConfig(config), fallback: false };
  } catch (err) {
    warn(
      logger,
      `[sowa] failed to derive compaction policy from "${root}"; falling back to manual compaction policy`,
      err,
    );
    return { root, policy: manualPolicy(), fallback: true };
  }
}
