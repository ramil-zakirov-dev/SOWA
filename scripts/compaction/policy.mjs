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
  const detail = err instanceof Error ? err.message : err === undefined ? '' : String(err);
  const line = detail ? `${message}: ${detail}` : message;
  if (logger && typeof logger.warn === 'function') {
    logger.warn(line);
  } else {
    console.warn(line);
  }
};

export function policyFromConfig(config) {
  const compaction =
    config && typeof config === 'object' && !Array.isArray(config)
      ? config.compaction
      : undefined;
  const execution =
    config && typeof config === 'object' && !Array.isArray(config)
      ? config.execution
      : undefined;

  return {
    mode: compaction?.mode ?? DEFAULT_POLICY.mode,
    method: compaction?.method ?? DEFAULT_POLICY.method,
    autoStart: execution?.autoStart ?? DEFAULT_POLICY.autoStart,
  };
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
