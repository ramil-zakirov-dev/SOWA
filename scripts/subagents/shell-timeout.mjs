import {
  DEFAULT_SUBAGENTS,
  MAX_SHELL_TIMEOUT_MS,
  loadSowaConfig,
} from '../config.mjs';
import { resolveRepositoryRoot } from '../root.mjs';

export const SHELL_TIMEOUT_RULE_MARKER = '<!-- sowa:subagent-shell-timeout -->';
export { MAX_SHELL_TIMEOUT_MS };
export const DEFAULT_SHELL_TIMEOUT_POLICY = DEFAULT_SUBAGENTS.shellTimeout;

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const warningDetail = (err) => {
  if (err === undefined) return '';
  try {
    if (err instanceof Error) return err.message;
    if (typeof err === 'string') return err;
    return String(err);
  } catch {
    return 'unprintable error';
  }
};

const warn = (logger, message, err) => {
  const detail = warningDetail(err);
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

const describeRoot = (value) => {
  try {
    if (typeof value === 'string') return value;
    return String(value);
  } catch {
    return 'unprintable value';
  }
};

export function loadShellTimeoutPolicy(projectRoot, options = {}) {
  if (
    projectRoot === null ||
    projectRoot === undefined ||
    (typeof projectRoot === 'string' && projectRoot.trim().length === 0)
  ) {
    return DEFAULT_SHELL_TIMEOUT_POLICY;
  }

  const logger = options?.logger ?? console;

  let root;
  try {
    root = resolveRepositoryRoot(projectRoot);
  } catch (err) {
    warn(
      logger,
      `[sowa] failed to resolve repository root for "${describeRoot(projectRoot)}"; using the default shell timeout policy`,
      err,
    );
    return DEFAULT_SHELL_TIMEOUT_POLICY;
  }

  let config;
  try {
    config = loadSowaConfig(root);
  } catch (err) {
    warn(
      logger,
      `[sowa] failed to load configuration from "${root}"; using the default shell timeout policy`,
      err,
    );
    return DEFAULT_SHELL_TIMEOUT_POLICY;
  }

  const policy = config?.subagents?.shellTimeout;
  if (!isPlainObject(policy)) {
    warn(
      logger,
      `[sowa] configuration from "${root}" is missing the shell timeout policy; using the default shell timeout policy`,
    );
    return DEFAULT_SHELL_TIMEOUT_POLICY;
  }

  return policy;
}

const formatRuleLine = (rule, index) => {
  const pattern = isPlainObject(rule) && typeof rule.pattern === 'string' ? rule.pattern : '';
  const flags = isPlainObject(rule) && typeof rule.flags === 'string' ? rule.flags : '';
  const timeoutMs =
    isPlainObject(rule) && Number.isInteger(rule.timeoutMs) ? rule.timeoutMs : null;
  const timeoutText = timeoutMs === null ? 'invalid' : `${timeoutMs}`;
  return `${index + 1}. pattern ${JSON.stringify(pattern)}, flags ${JSON.stringify(flags)}, timeout ${timeoutText} milliseconds`;
};

export function buildShellTimeoutRule(policy = DEFAULT_SHELL_TIMEOUT_POLICY) {
  const resolved = isPlainObject(policy) ? policy : DEFAULT_SHELL_TIMEOUT_POLICY;
  const maxTimeoutMs =
    Number.isInteger(resolved.maxTimeoutMs) && resolved.maxTimeoutMs > 0
      ? resolved.maxTimeoutMs
      : DEFAULT_SHELL_TIMEOUT_POLICY.maxTimeoutMs;
  const defaultTimeoutMs =
    Number.isInteger(resolved.defaultTimeoutMs) && resolved.defaultTimeoutMs > 0
      ? resolved.defaultTimeoutMs
      : maxTimeoutMs;
  const rules = Array.isArray(resolved.rules) ? resolved.rules : [];

  const lines = [
    SHELL_TIMEOUT_RULE_MARKER,
    '## Mandatory Shell Timeout Policy',
    '',
    'This SOWA runtime policy is appended by the plugin and applies to every shell command you run:',
    '',
    `- Maximum shell timeout: ${maxTimeoutMs} milliseconds.`,
    `- Default shell timeout: ${defaultTimeoutMs} milliseconds.`,
    '- Invoke every shell command directly with the `shell` tool and an explicit integer `timeout` in milliseconds.',
    `- Select \`timeout\` from the first matching rule in the ordered project rules below, matched against the full shell command string. If no rule matches, use the default \`timeout\` of ${defaultTimeoutMs} milliseconds. Omitting \`timeout\`, passing \`0\`, using any other value, or exceeding ${maxTimeoutMs} milliseconds is forbidden.`,
    '- Never invoke shell commands through Code Mode (`execute`): `execute` has no `timeout` parameter and its shell commands can run until they exit.',
    '- `background: true` is allowed only for long-running service or server commands, and only with an explicit integer `timeout` in milliseconds selected by the same rule logic; the host stops a background command when that timeout expires.',
    '- Do not wait for or poll a background command; continue only with work that does not depend on its completion.',
    '- If a foreground command reaches its timeout and moves to the background, or a background service fails, times out, or stops while the task depends on it, report a blocker using the existing agent report contract (the report section defined by your prompt, or the final response when no blocker section exists) without inventing a new report heading.',
    '',
    '### Project Shell Timeout Rules (first matching rule wins; evaluated in order)',
    '',
  ];

  if (rules.length === 0) {
    lines.push('- No project regex rules are configured; every shell command uses the default timeout.');
  } else {
    for (let index = 0; index < rules.length; index += 1) {
      lines.push(`- ${formatRuleLine(rules[index], index)}`);
    }
  }

  return `${lines.join('\n')}\n`;
}

export function applyShellTimeoutRule(agent, policy = DEFAULT_SHELL_TIMEOUT_POLICY) {
  if (!isPlainObject(agent)) {
    throw new Error('applyShellTimeoutRule requires an agent object');
  }

  const prompt = typeof agent.prompt === 'string' ? agent.prompt : '';
  if (prompt.includes(SHELL_TIMEOUT_RULE_MARKER)) {
    return { ...agent };
  }

  const rule = buildShellTimeoutRule(policy);
  return {
    ...agent,
    prompt: `${prompt.trimEnd()}\n\n---\n\n${rule}`,
  };
}
