/**
 * SOWA (Superpowers OpenCode Workflow Agents) — OpenCode V2 plugin.
 *
 * Pure ESM JavaScript with zero runtime dependencies.
 * Registers seven workflow subagents via `ctx.agent.transform`, eight slice
 * lifecycle and plan-acceptance tools and the direct `sowa_compact` tool via
 * `ctx.tool.transform`, session hooks on `context`, `compaction`, and `generate` that guard bound
 * slice sessions and inject the workflow bootstrap while keeping prefix caching
 * aligned, and a separate `prompt` hook plus filtered event subscription for
 * compaction automation.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  COMPACTION_EVENT_TYPES,
  createCompactionController,
} from './scripts/compaction/controller.mjs';
import { normalizePlanPath, normalizeRepositoryFilePath } from './scripts/compaction/plan-path.mjs';
import { countPlanTasks, shouldSkipPlanCompaction } from './scripts/compaction/plan-tasks.mjs';
import { resolvePolicyForDirectory } from './scripts/compaction/policy.mjs';
import { resolveRepositoryRoot, resolveSessionDirectory } from './scripts/root.mjs';
import {
  DEFAULT_SHELL_TIMEOUT_POLICY,
  applyShellTimeoutRule,
  loadShellTimeoutPolicy,
} from './scripts/subagents/shell-timeout.mjs';
import { SliceError } from './scripts/slice/errors.mjs';
import * as gitModule from './scripts/slice/git.mjs';
import { loadConfig as loadSliceConfig } from './scripts/slice/config.mjs';
import * as lifecycleModule from './scripts/slice/lifecycle.mjs';
import * as stateModule from './scripts/slice/state.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_AGENTS_DIR = path.join(__dirname, 'agents');
const DEFAULT_WORKFLOW_PATH = path.join(__dirname, 'rules', 'workflow.md');
const DEFAULT_SKILLS_DIR = path.join(__dirname, 'skills');

export const BOOTSTRAP_MARKER = '<!-- sowa:workflow-bootstrap -->';
export const SESSION_HOOK_NAMES = ['context', 'compaction', 'generate'];
export const COMPACTION_TOOL_NAME = 'sowa_compact';
export const SOWA_INIT_COMMAND_NAME = 'sowa-init';
export const SOWA_INIT_SKILL_ID = 'sowa-config';
export const SOWA_INIT_PROMPT =
  'Help configure SOWA in this project by following the sowa-config skill workflow.';

const CHILD_SESSION_CACHE_MAX = 512;
const _childSessionCache = new Map();
const _bootstrapCache = new Map();
const CLI_PLACEHOLDER = '{{SOWA_CLI}}';

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0;

const describeErrorValue = (value) => {
  if (value instanceof Error) return value.message;
  if (typeof value === 'string') return value;
  if (isPlainObject(value)) {
    if (typeof value.message === 'string') return value.message;
    if (typeof value.error === 'string') return value.error;
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
};

const unquote = (value) => value.replace(/^(["'])([\s\S]*)\1$/, '$2');

/**
 * Parse an agent markdown file with a flat YAML frontmatter block plus a
 * `permissions:` list of `{ action, resource, effect }` mappings.
 */
export function parseAgentMarkdown(raw, id) {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    throw new Error(`Agent "${id}" is missing YAML frontmatter.`);
  }

  const frontmatterLines = match[1].split(/\r?\n/);
  const prompt = match[2].trim();
  const meta = {};
  const permissions = [];
  let inPermissions = false;
  let currentPermission = null;

  for (const line of frontmatterLines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (/^permissions:\s*$/.test(line)) {
      inPermissions = true;
      continue;
    }

    if (inPermissions) {
      const listItemMatch = line.match(/^\s*-\s+([A-Za-z0-9_-]+):\s*(.+)$/);
      if (listItemMatch) {
        currentPermission = {
          [listItemMatch[1]]: unquote(listItemMatch[2].trim()),
        };
        permissions.push(currentPermission);
        continue;
      }

      const nestedMatch = line.match(/^\s{2,}([A-Za-z0-9_-]+):\s*(.+)$/);
      if (nestedMatch && currentPermission) {
        currentPermission[nestedMatch[1]] = unquote(nestedMatch[2].trim());
        continue;
      }

      if (!/^\s/.test(line)) {
        inPermissions = false;
        currentPermission = null;
      } else {
        continue;
      }
    }

    const kvMatch = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (kvMatch) {
      meta[kvMatch[1]] = unquote(kvMatch[2].trim());
    }
  }

  if (!meta.description) {
    throw new Error(`Agent "${id}" is missing required frontmatter field "description".`);
  }
  if (!meta.mode) {
    throw new Error(`Agent "${id}" is missing required frontmatter field "mode".`);
  }
  if (!prompt) {
    throw new Error(`Agent "${id}" has an empty prompt body.`);
  }

  const agent = {
    id,
    name: id,
    description: meta.description,
    mode: meta.mode,
    prompt,
  };

  if (permissions.length > 0) {
    agent.permissions = permissions;
  }

  return agent;
}

/**
 * Parse a skill markdown file with flat YAML frontmatter and a non-empty body.
 */
export function parseSkillMarkdown(raw, id) {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    throw new Error(`Skill "${id}" is missing YAML frontmatter.`);
  }

  const meta = {};
  for (const line of match[1].split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const kvMatch = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (kvMatch) {
      meta[kvMatch[1]] = unquote(kvMatch[2].trim());
    }
  }

  if (!isNonEmptyString(meta.name)) {
    throw new Error(`Skill "${id}" is missing required frontmatter field "name".`);
  }
  if (!isNonEmptyString(meta.description)) {
    throw new Error(`Skill "${id}" is missing required frontmatter field "description".`);
  }
  const content = match[2].trim();
  if (!content) {
    throw new Error(`Skill "${id}" has an empty skill body.`);
  }

  return {
    id,
    name: meta.name,
    description: meta.description,
    content,
  };
}

/**
 * Resolve the deterministic node invocation for the slice CLI under a SOWA root.
 */
export function resolveCliInvocation(sowaRoot = __dirname) {
  const root = sowaRoot === undefined || sowaRoot === null ? __dirname : sowaRoot;
  if (!isNonEmptyString(root)) {
    throw new Error('resolveCliInvocation requires a non-empty SOWA root path');
  }
  const cliPath = path.resolve(root, 'scripts', 'slice.mjs');
  return `node "${cliPath}"`;
}

const resolveCliForLoadOptions = (options) => {
  if (isPlainObject(options) && isNonEmptyString(options.cliInvocation)) {
    return options.cliInvocation;
  }
  const sowaRoot = isPlainObject(options) ? options.sowaRoot : undefined;
  return resolveCliInvocation(sowaRoot);
};

const replaceCliPlaceholder = (text, cliInvocation) =>
  text.includes(CLI_PLACEHOLDER) ? text.split(CLI_PLACEHOLDER).join(cliInvocation) : text;

/**
 * Load all `*.md` agent definitions from `agentsDir` in deterministic order.
 */
export function loadAgents(agentsDir = DEFAULT_AGENTS_DIR, options = {}) {
  if (!fs.existsSync(agentsDir)) return [];
  const cliInvocation = resolveCliForLoadOptions(options);
  const shellTimeoutPolicy =
    isPlainObject(options) && isPlainObject(options.shellTimeoutPolicy)
      ? options.shellTimeoutPolicy
      : DEFAULT_SHELL_TIMEOUT_POLICY;

  return fs
    .readdirSync(agentsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => {
      const id = entry.name.slice(0, -3);
      const raw = fs.readFileSync(path.join(agentsDir, entry.name), 'utf8');
      const agent = parseAgentMarkdown(replaceCliPlaceholder(raw, cliInvocation), id);
      return applyShellTimeoutRule(agent, shellTimeoutPolicy);
    });
}

/**
 * Load and cache the workflow bootstrap string wrapped in a stable marker.
 */
export function loadWorkflowBootstrap(workflowPath = DEFAULT_WORKFLOW_PATH, options = {}) {
  const cliInvocation = resolveCliForLoadOptions(options);
  const cacheKey = `${workflowPath}\0${cliInvocation}`;
  if (_bootstrapCache.has(cacheKey)) {
    return _bootstrapCache.get(cacheKey);
  }
  if (!fs.existsSync(workflowPath)) {
    _bootstrapCache.set(cacheKey, null);
    return null;
  }
  const raw = fs.readFileSync(workflowPath, 'utf8');
  const body = replaceCliPlaceholder(raw, cliInvocation).trim();
  const bootstrap = body ? `${BOOTSTRAP_MARKER}\n${body}` : null;
  _bootstrapCache.set(cacheKey, bootstrap);
  return bootstrap;
}

/**
 * Load skill definitions from immediate subdirectories containing `SKILL.md`.
 */
export function loadSkills(skillsDir = DEFAULT_SKILLS_DIR, options = {}) {
  if (!fs.existsSync(skillsDir)) return [];
  const cliInvocation = resolveCliForLoadOptions(options);

  return fs
    .readdirSync(skillsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const skillPath = path.resolve(skillsDir, entry.name, 'SKILL.md');
      let stat;
      try {
        stat = fs.statSync(skillPath);
      } catch {
        return null;
      }
      if (!stat.isFile()) return null;
      const raw = replaceCliPlaceholder(
        fs.readFileSync(skillPath, 'utf8'),
        cliInvocation,
      );
      const skill = parseSkillMarkdown(raw, entry.name);
      return {
        id: skill.id,
        name: skill.name,
        description: skill.description,
        path: skillPath,
        content: skill.content,
      };
    })
    .filter((skill) => skill !== null)
    .sort((a, b) => a.id.localeCompare(b.id));
}

const cacheChildSession = (sessionID, isChild) => {
  if (_childSessionCache.size >= CHILD_SESSION_CACHE_MAX) {
    let toDrop = Math.ceil(CHILD_SESSION_CACHE_MAX / 4);
    for (const key of _childSessionCache.keys()) {
      if (toDrop-- <= 0) break;
      _childSessionCache.delete(key);
    }
  }
  _childSessionCache.set(sessionID, isChild);
};

/**
 * Determine whether `sessionID` belongs to a subagent (child) session.
 * Uses a bounded cache and fails open on lookup errors.
 */
export async function isChildSession(fetchSession, sessionID, { useCache = true } = {}) {
  if (!sessionID) return false;
  if (useCache && _childSessionCache.has(sessionID)) {
    return _childSessionCache.get(sessionID);
  }

  try {
    const result = await fetchSession(sessionID);
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
      throw new Error('Session lookup returned no usable record');
    }
    if (result.error != null || result.response?.ok === false) {
      throw new Error('Session lookup failed');
    }
    const session = 'data' in result ? result.data : result;
    if (!session || typeof session !== 'object' || Array.isArray(session) || session.id !== sessionID) {
      throw new Error('Session lookup returned an invalid session identity');
    }
    if (
      session.parentID !== undefined &&
      (typeof session.parentID !== 'string' || session.parentID.length === 0)
    ) {
      throw new Error('Session lookup returned an invalid parent identity');
    }
    const isChild = session.parentID !== undefined;
    if (useCache) cacheChildSession(sessionID, isChild);
    return isChild;
  } catch (err) {
    console.error('[sowa] session lookup failed, treating session as top-level:', err);
    return false;
  }
}

/**
 * Register agents into OpenCode V2 without letting a single rejected agent
 * tear down the entire plugin generation.
 */
export async function registerAgents(ctx, agents, { logger = console } = {}) {
  if (!ctx?.agent || typeof ctx.agent.transform !== 'function') {
    logger.warn('[sowa] ctx.agent.transform is unavailable; skipping agent registration');
    return;
  }

  await ctx.agent.transform((draft) => {
    for (const agent of agents) {
      try {
        if (typeof draft.add === 'function') {
          draft.add(agent);
        } else if (typeof draft.update === 'function') {
          draft.update(agent.id, (target) => Object.assign(target, agent));
        } else {
          logger.warn(`[sowa] agent draft API unsupported; skipped "${agent.id}"`);
        }
      } catch (err) {
        logger.error(`[sowa] agent "${agent.id}" rejected by host, skipping:`, err);
      }
    }
  });
}

/**
 * Register skills through the OpenCode V2 skill transform API with graceful
 * degradation when the host lacks the API and isolated per-skill failures.
 * `skills` may be an array or a loader function re-read on every transform
 * replay so skill file changes become visible after a host skill reload.
 */
export async function registerSkills(ctx, skills, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const logger = opts.logger ?? console;
  if (!ctx?.skill || typeof ctx.skill.transform !== 'function') {
    logger.warn?.('[sowa] ctx.skill.transform is unavailable; skipping skill registration');
    return { registered: [] };
  }

  const loadCurrentSkills = () => {
    if (typeof skills !== 'function') return Array.isArray(skills) ? skills : [];
    try {
      const loaded = skills();
      return Array.isArray(loaded) ? loaded : [];
    } catch (err) {
      logger.error?.('[sowa] skill loading failed; skipping skill registration:', err);
      return [];
    }
  };

  const registered = [];
  const transformResult = await ctx.skill.transform((draft) => {
    registered.length = 0;
    for (const skill of loadCurrentSkills()) {
      try {
        const hasGet = typeof draft?.get === 'function';
        const hasUpdate = typeof draft?.update === 'function';
        const hasAdd = typeof draft?.add === 'function';
        if (hasGet && hasUpdate && draft.get(skill.id)) {
          draft.update(skill.id, (target) => Object.assign(target, skill));
        } else if (hasAdd) {
          draft.add(skill);
        } else if (hasUpdate) {
          draft.update(skill.id, (target) => Object.assign(target, skill));
        } else {
          logger.warn?.(`[sowa] skill draft API unsupported; skipped "${skill.id}"`);
          continue;
        }
        registered.push(skill.id);
      } catch (err) {
        logger.error?.(
          `[sowa] skill "${skill.id}" rejected by host, skipping:`,
          err,
        );
      }
    }
  });

  const result = { registered };
  if (typeof transformResult === 'function') {
    result.dispose = transformResult;
  } else if (isPlainObject(transformResult) && typeof transformResult.dispose === 'function') {
    result.dispose = () => transformResult.dispose();
  }
  return result;
}

const SKILL_WATCH_DEBOUNCE_MS = 100;

/**
 * Watch the skills directory and reload the host skill registry so added,
 * updated, or removed skill files become visible without a full plugin reload.
 */
export function watchSkills(ctx, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const logger = opts.logger ?? console;
  const reload = ctx?.skill?.reload;
  const skillsDir = opts.skillsDir;
  if (typeof reload !== 'function' || !isNonEmptyString(skillsDir)) {
    return { stop() {} };
  }
  const debounceMs =
    typeof opts.debounceMs === 'number' && Number.isFinite(opts.debounceMs) && opts.debounceMs >= 0
      ? opts.debounceMs
      : SKILL_WATCH_DEBOUNCE_MS;
  const watch = typeof opts.watch === 'function' ? opts.watch : fs.watch;
  let watcher;
  let timer = null;
  let stopped = false;

  const reloadNow = () => {
    timer = null;
    if (stopped) return;
    try {
      const result = reload.call(ctx.skill);
      if (result && typeof result.then === 'function') {
        result.then(undefined, (err) => {
          logger.error?.('[sowa] skill reload failed:', err);
        });
      }
    } catch (err) {
      logger.error?.('[sowa] skill reload failed:', err);
    }
  };
  const scheduleReload = () => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(reloadNow, debounceMs);
    if (typeof timer.unref === 'function') timer.unref();
  };

  try {
    watcher = watch(skillsDir, { recursive: true }, scheduleReload);
  } catch (err) {
    logger.warn?.(
      '[sowa] skills watcher unavailable; skill updates require a plugin reload:',
      err,
    );
    return { stop() {} };
  }
  try {
    watcher?.on?.('error', (err) => {
      logger.warn?.('[sowa] skills watcher failed:', err);
    });
  } catch {
    // Optional error subscription; watchers without it remain usable.
  }

  return {
    stop() {
      if (stopped) return;
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      try {
        watcher?.close?.();
      } catch (err) {
        logger.warn?.('[sowa] skills watcher close failed:', err);
      }
    },
  };
}

/**
 * Create the idempotent V2 session hook callback for workflow bootstrap injection.
 */
export function createBootstrapHook({
  ctx,
  getBootstrap = () => loadWorkflowBootstrap(),
  useChildCache = true,
  logger = console,
}) {
  return async (event) => {
    try {
      const bootstrap = getBootstrap();
      if (!bootstrap || !event?.messages?.length) return;

      const firstUser = event.messages.find((message) => message.role === 'user');
      if (firstUser && (!firstUser.content || firstUser.content.length === 0)) return;
      if (
        firstUser?.content.some(
          (part) => part.type === 'text' && typeof part.text === 'string' && part.text.startsWith(BOOTSTRAP_MARKER),
        )
      ) {
        return;
      }

      if (
        typeof ctx?.session?.get === 'function' &&
        (await isChildSession((id) => ctx.session.get({ sessionID: id }), event.sessionID, {
          useCache: useChildCache,
        }))
      ) {
        return;
      }

      if (firstUser) {
        firstUser.content.unshift({ type: 'text', text: bootstrap });
      } else {
        event.messages.push({ role: 'user', content: [{ type: 'text', text: bootstrap }] });
      }
    } catch (err) {
      logger.error('[sowa] session hook failed:', err);
    }
  };
}

const wrapSliceToolError = (err, toolName) => {
  if (err instanceof SliceError) return err;
  const detail = err instanceof Error ? err.message : String(err);
  return new Error(`${toolName} failed: ${detail}`);
};

const SESSION_MOVE_UNAVAILABLE =
  'ctx.session.move is unavailable; cannot move the session';

/**
 * Build a lifecycle session adapter over the OpenCode V2 plugin session API.
 * Session lookup results may be wrapped as `{ data: session }` or returned
 * directly; identity and directory are validated before use.
 */
export function createSessionController(ctx) {
  return {
    get capabilities() {
      const sessionApi = ctx?.session;
      return {
        getDirectory: Boolean(sessionApi && typeof sessionApi.get === 'function'),
        move: Boolean(sessionApi && typeof sessionApi.move === 'function'),
      };
    },
    async getDirectory(sessionId) {
      return resolveSessionDirectory(ctx, sessionId);
    },
    async move(sessionId, directory) {
      if (!isNonEmptyString(sessionId)) {
        throw new Error('Session move requires a non-empty session id');
      }
      if (!isNonEmptyString(directory)) {
        throw new Error('Session move requires a non-empty target directory');
      }
      const sessionApi = ctx?.session;
      if (!sessionApi || typeof sessionApi.move !== 'function') {
        throw new Error(SESSION_MOVE_UNAVAILABLE);
      }
      const result = await Promise.resolve(
        sessionApi.move({ sessionID: sessionId, directory }),
      );
      if (isPlainObject(result)) {
        if (result.error != null) {
          throw new Error(`Session move failed: ${describeErrorValue(result.error)}`);
        }
        if (result.response && result.response.ok === false) {
          throw new Error(
            `Session move failed: ${describeErrorValue(
              result.response.error ?? result.response,
            )}`,
          );
        }
        if (result.ok === false) {
          throw new Error(`Session move failed: ${describeErrorValue(result)}`);
        }
      }
    },
  };
}

const validateMainRootValue = (raw, source) => {
  if (!isNonEmptyString(raw)) {
    throw new Error(`Failed to resolve the repository main root (${source})`);
  }
  return path.resolve(raw);
};

const createToolSessionController = (ctx, deps) => {
  if (
    isPlainObject(deps?.sessionController) &&
    typeof deps.sessionController.getDirectory === 'function' &&
    typeof deps.sessionController.move === 'function'
  ) {
    return deps.sessionController;
  }
  if (
    deps?.session &&
    typeof deps.session.getDirectory === 'function' &&
    typeof deps.session.move === 'function'
  ) {
    return deps.session;
  }
  if (deps?.session && typeof deps.session === 'object') {
    return createSessionController({
      ...(isPlainObject(ctx) ? ctx : {}),
      session: deps.session,
    });
  }
  return createSessionController(ctx);
};

const lifecycleExtrasFromDeps = (deps) => {
  const extras = {};
  if (deps?.env !== undefined) extras.env = deps.env;
  if (deps?.stateHome !== undefined) extras.stateHome = deps.stateHome;
  if (deps?.lifecycleDeps !== undefined) extras.deps = deps.lifecycleDeps;
  return extras;
};

const resolveLifecycleFunction = (deps, name) => {
  if (isPlainObject(deps?.lifecycle) && typeof deps.lifecycle[name] === 'function') {
    return deps.lifecycle[name];
  }
  if (typeof deps?.[name] === 'function') return deps[name];
  if (typeof lifecycleModule[name] === 'function') return lifecycleModule[name];
  throw new Error(`Lifecycle operation "${name}" is unavailable`);
};

const readToolSessionId = (context) => {
  for (const candidate of [context?.sessionID, context?.sessionId, context?.session?.id]) {
    if (isNonEmptyString(candidate)) return candidate;
  }
  return null;
};

const assertToolInputObject = (input, toolName) => {
  if (!isPlainObject(input)) {
    throw new Error(`${toolName} requires an input object`);
  }
};

const requireToolString = (input, key, toolName) => {
  if (!isNonEmptyString(input[key])) {
    throw new Error(`${toolName} requires a non-empty string "${key}"`);
  }
  return input[key];
};

const optionalToolString = (input, key, toolName) => {
  if (input[key] === undefined) return undefined;
  if (!isNonEmptyString(input[key])) {
    throw new Error(`${toolName} option "${key}" must be a non-empty string`);
  }
  return input[key];
};

const SLICE_LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SLICE_CONTEXT_FIELDS = ['stage_id', 'slice_id', 'next_slice_id'];

const requireSliceLabel = (input, key, toolName) => {
  const value = input[key];
  if (value === undefined) {
    throw new Error(`${toolName} requires "${key}" for gate "slice_pass"`);
  }
  if (typeof value !== 'string' || !SLICE_LABEL_PATTERN.test(value)) {
    throw new Error(
      `${toolName} requires "${key}" to be a non-empty identifier matching ${SLICE_LABEL_PATTERN} for gate "slice_pass"`,
    );
  }
  return value;
};

const readSliceContext = (input, toolName) => {
  if (input.plan_path !== undefined) {
    throw new Error(
      `${toolName} rejects "plan_path" for gate "slice_pass"; "plan_path" is only valid for gate "plan_ready"`,
    );
  }
  const stageId = requireSliceLabel(input, 'stage_id', toolName);
  const sliceId = requireSliceLabel(input, 'slice_id', toolName);
  const nextSliceId = requireSliceLabel(input, 'next_slice_id', toolName);
  if (nextSliceId === sliceId) {
    throw new Error(
      `${toolName} requires "next_slice_id" to differ from "slice_id" for gate "slice_pass"`,
    );
  }
  return { stageId, sliceId, nextSliceId };
};

const requireToolSessionId = (context, toolName) => {
  const sessionId = readToolSessionId(context);
  if (!sessionId) {
    throw new Error(`${toolName} requires a session context with context.sessionID`);
  }
  return sessionId;
};

const resolveToolProjectRoot = async (ctx, context, deps, toolName) => {
  if (isNonEmptyString(deps?.projectRoot)) return path.resolve(deps.projectRoot);
  if (isNonEmptyString(deps?.cwd)) return path.resolve(deps.cwd);
  const sessionId = readToolSessionId(context);
  if (!sessionId) {
    throw new Error(
      `${toolName} requires a session context or a configured project root to resolve the repository root`,
    );
  }
  const sessionDirectory = await resolveSessionDirectory(ctx, sessionId);
  return resolveRepositoryRoot(sessionDirectory);
};

const resolveToolMainRoot = async (ctx, context, deps, toolName, projectRoot) => {
  if (isNonEmptyString(deps?.mainRoot)) return path.resolve(deps.mainRoot);
  const resolvedProjectRoot =
    projectRoot ?? (await resolveToolProjectRoot(ctx, context, deps, toolName));
  if (typeof deps?.mainRoot === 'function') {
    const raw = await Promise.resolve(deps.mainRoot(resolvedProjectRoot));
    return validateMainRootValue(raw, 'deps.mainRoot');
  }
  if (typeof deps?.resolveMainRoot === 'function') {
    const raw = await Promise.resolve(deps.resolveMainRoot(resolvedProjectRoot));
    return validateMainRootValue(raw, 'deps.resolveMainRoot');
  }
  const raw = await Promise.resolve(gitModule.resolveMainRoot(resolvedProjectRoot));
  return validateMainRootValue(raw, 'git resolveMainRoot');
};

const formatSliceRecordResult = (actionLabel, requestedSliceId, result) => {
  if (isPlainObject(result) && result.deleted === true) {
    const lines = [`Slice ${requestedSliceId}: ${actionLabel}; record removed`];
    if (Array.isArray(result.warnings)) {
      for (const warning of result.warnings) {
        lines.push(`Warning: ${String(warning)}`);
      }
    }
    return lines.join('\n');
  }
  if (!isPlainObject(result)) {
    return `Slice ${requestedSliceId}: ${actionLabel} completed`;
  }
  const sliceId = isNonEmptyString(result.sliceId) ? result.sliceId : requestedSliceId;
  const phase = isNonEmptyString(result.phase) ? result.phase : 'unknown';
  const lines = [`Slice ${sliceId}: phase ${phase}`];
  if (isPlainObject(result.pendingMove)) {
    const pending = result.pendingMove;
    const reason = isNonEmptyString(pending.reason) ? pending.reason : 'move';
    const target = isNonEmptyString(pending.targetDirectory)
      ? pending.targetDirectory
      : 'unknown';
    lines.push(`Pending move: ${reason} -> ${target}`);
  }
  if (isNonEmptyString(result.sessionId)) lines.push(`Session: ${result.sessionId}`);
  if (isNonEmptyString(result.worktreePath)) lines.push(`Worktree: ${result.worktreePath}`);
  if (isNonEmptyString(result.branch)) lines.push(`Branch: ${result.branch}`);
  if (Array.isArray(result.warnings)) {
    for (const warning of result.warnings) {
      lines.push(`Warning: ${String(warning)}`);
    }
  }
  return lines.join('\n');
};

const sliceIdInputSchema = () => ({
  type: 'object',
  properties: {
    sliceId: {
      type: 'string',
      minLength: 1,
      description: 'Slice id of the existing slice',
    },
  },
  required: ['sliceId'],
  additionalProperties: false,
});

const formatAcceptedPlanResult = (result) => {
  const lines = [`Plan accepted: slice ${result.sliceId}`];
  lines.push('Mode: direct (worktree isolation disabled)');
  if (isNonEmptyString(result.docsCommit)) {
    lines.push(`Docs commit: ${result.docsCommit}`);
  }
  if (isNonEmptyString(result.specPath)) lines.push(`Spec: ${result.specPath}`);
  if (isNonEmptyString(result.planPath)) lines.push(`Plan: ${result.planPath}`);
  if (result.alreadyCommitted === true) lines.push('Docs already committed');
  return lines.join('\n');
};

const createPlanAcceptToolDefinition = ({ ctx, deps }) => ({
  name: 'sowa_plan_accept',
  description:
    'Accept the saved slice plan into work before the first task: path-scoped commit the spec and plan markdown; when worktree isolation is enabled also start the isolated slice worktree and move this session into it.',
  options: { codemode: false },
  input: {
    type: 'object',
    properties: {
      spec: {
        type: 'string',
        minLength: 1,
        description: 'Path to the spec file relative to the main checkout, or absolute',
      },
      plan: {
        type: 'string',
        minLength: 1,
        description: 'Path to the plan file relative to the main checkout, or absolute',
      },
      sliceId: {
        type: 'string',
        minLength: 1,
        description: 'Optional explicit slice id; the canonical id is returned',
      },
    },
    required: ['spec', 'plan'],
    additionalProperties: false,
  },
  async execute(input, context) {
    try {
      assertToolInputObject(input, 'sowa_plan_accept');
      const spec = requireToolString(input, 'spec', 'sowa_plan_accept');
      const plan = requireToolString(input, 'plan', 'sowa_plan_accept');
      const sliceId = optionalToolString(input, 'sliceId', 'sowa_plan_accept');
      const sessionId = requireToolSessionId(context, 'sowa_plan_accept');
      const projectRoot = await resolveToolProjectRoot(
        ctx,
        context,
        deps,
        'sowa_plan_accept',
      );
      let mainRoot;
      try {
        mainRoot = await resolveToolMainRoot(
          ctx,
          context,
          deps,
          'sowa_plan_accept',
          projectRoot,
        );
      } catch (err) {
        if (!fs.existsSync(path.join(projectRoot, '.git'))) {
          const loaded = loadSliceConfig(projectRoot, {
            env: isPlainObject(deps.env) ? deps.env : process.env,
          });
          if (isPlainObject(loaded) && isPlainObject(loaded.worktree) &&
              loaded.worktree.enabled === true) {
            throw err;
          }
          return {
            content: `Plan markdown not committed: project "${projectRoot}" is not a git repository and worktree isolation is disabled.`,
          };
        }
        throw err;
      }
      const request = {
        mainRoot,
        inputRoot: projectRoot,
        specPath: path.resolve(mainRoot, spec),
        planPath: path.resolve(mainRoot, plan),
        sessionId,
        session: createToolSessionController(ctx, deps),
        ...lifecycleExtrasFromDeps(deps),
      };
      if (sliceId !== undefined) request.sliceId = sliceId;
      const acceptPlanFn = resolveLifecycleFunction(deps, 'acceptPlan');
      const result = await Promise.resolve(acceptPlanFn(request));
      if (!isPlainObject(result)) {
        throw new Error('sowa_plan_accept did not return a result');
      }
      if (result.mode === 'direct') {
        return { content: formatAcceptedPlanResult(result) };
      }
      if (!isNonEmptyString(result.sliceId)) {
        throw new Error('sowa_plan_accept did not return a canonical slice id');
      }
      return { content: formatSliceRecordResult('started', result.sliceId, result) };
    } catch (err) {
      throw wrapSliceToolError(err, 'sowa_plan_accept');
    }
  },
});

const createStartToolDefinition = ({ ctx, deps }) => ({
  name: 'sowa_slice_start',
  description:
    'Start an isolated slice from new untracked spec and plan files, move this session into the slice worktree, and return the canonical slice id.',
  options: { codemode: false },
  input: {
    type: 'object',
    properties: {
      spec: {
        type: 'string',
        minLength: 1,
        description: 'Path to the spec file relative to the main checkout, or absolute',
      },
      plan: {
        type: 'string',
        minLength: 1,
        description: 'Path to the plan file relative to the main checkout, or absolute',
      },
      sliceId: {
        type: 'string',
        minLength: 1,
        description: 'Optional explicit slice id; the canonical id is returned',
      },
    },
    required: ['spec', 'plan'],
    additionalProperties: false,
  },
  async execute(input, context) {
    try {
      assertToolInputObject(input, 'sowa_slice_start');
      const spec = requireToolString(input, 'spec', 'sowa_slice_start');
      const plan = requireToolString(input, 'plan', 'sowa_slice_start');
      const sliceId = optionalToolString(input, 'sliceId', 'sowa_slice_start');
      const sessionId = requireToolSessionId(context, 'sowa_slice_start');
      const projectRoot = await resolveToolProjectRoot(
        ctx,
        context,
        deps,
        'sowa_slice_start',
      );
      const mainRoot = await resolveToolMainRoot(
        ctx,
        context,
        deps,
        'sowa_slice_start',
        projectRoot,
      );
      const request = {
        mainRoot,
        inputRoot: projectRoot,
        specPath: path.resolve(mainRoot, spec),
        planPath: path.resolve(mainRoot, plan),
        sessionId,
        session: createToolSessionController(ctx, deps),
        ...lifecycleExtrasFromDeps(deps),
      };
      if (sliceId !== undefined) request.sliceId = sliceId;
      const startSliceFn = resolveLifecycleFunction(deps, 'startSlice');
      const result = await Promise.resolve(startSliceFn(request));
      if (!isPlainObject(result) || !isNonEmptyString(result.sliceId)) {
        throw new Error('sowa_slice_start did not return a canonical slice id');
      }
      return { content: formatSliceRecordResult('started', result.sliceId, result) };
    } catch (err) {
      throw wrapSliceToolError(err, 'sowa_slice_start');
    }
  },
});

const createSliceActionToolDefinition = ({
  ctx,
  deps,
  toolName,
  description,
  lifecycleName,
  actionLabel,
}) => ({
  name: toolName,
  description,
  options: { codemode: false },
  input: sliceIdInputSchema(),
  async execute(input, context) {
    try {
      assertToolInputObject(input, toolName);
      const sliceId = requireToolString(input, 'sliceId', toolName);
      const sessionId = requireToolSessionId(context, toolName);
      const mainRoot = await resolveToolMainRoot(ctx, context, deps, toolName);
      const lifecycleFn = resolveLifecycleFunction(deps, lifecycleName);
      const result = await Promise.resolve(
        lifecycleFn({
          mainRoot,
          sliceId,
          sessionId,
          session: createToolSessionController(ctx, deps),
          ...lifecycleExtrasFromDeps(deps),
        }),
      );
      return { content: formatSliceRecordResult(actionLabel, sliceId, result) };
    } catch (err) {
      throw wrapSliceToolError(err, toolName);
    }
  },
});

const createDiscardToolDefinition = ({ ctx, deps }) => ({
  name: 'sowa_slice_discard',
  description:
    'Discard an unmerged slice without merging, destroying its worktree, branch, sandbox volumes, portproxy rules, and records.',
  options: { codemode: false },
  input: {
    type: 'object',
    properties: {
      sliceId: {
        type: 'string',
        minLength: 1,
        description: 'Slice id of the unmerged slice to discard',
      },
      force: {
        type: 'boolean',
        description: 'Allow discarding a dirty worktree',
      },
    },
    required: ['sliceId'],
    additionalProperties: false,
  },
  async execute(input, context) {
    try {
      assertToolInputObject(input, 'sowa_slice_discard');
      const sliceId = requireToolString(input, 'sliceId', 'sowa_slice_discard');
      if (input.force !== undefined && typeof input.force !== 'boolean') {
        throw new Error('sowa_slice_discard option "force" must be a boolean');
      }
      const sessionId = requireToolSessionId(context, 'sowa_slice_discard');
      const mainRoot = await resolveToolMainRoot(
        ctx,
        context,
        deps,
        'sowa_slice_discard',
      );
      const request = {
        mainRoot,
        sliceId,
        sessionId,
        session: createToolSessionController(ctx, deps),
        ...lifecycleExtrasFromDeps(deps),
      };
      if (input.force !== undefined) request.force = input.force;
      const discardSliceFn = resolveLifecycleFunction(deps, 'discardSlice');
      const result = await Promise.resolve(discardSliceFn(request));
      return { content: formatSliceRecordResult('discarded', sliceId, result) };
    } catch (err) {
      throw wrapSliceToolError(err, 'sowa_slice_discard');
    }
  },
});

const createStatusToolDefinition = ({ ctx, deps }) => ({
  name: 'sowa_slice_status',
  description:
    'Return slice status rows as JSON; omit sliceId to list all recorded slices or pass sliceId for one slice.',
  options: { codemode: false },
  input: {
    type: 'object',
    properties: {
      sliceId: {
        type: 'string',
        minLength: 1,
        description: 'Optional slice id for a single status row',
      },
    },
    required: [],
    additionalProperties: false,
  },
  async execute(input, context) {
    try {
      assertToolInputObject(input, 'sowa_slice_status');
      const sliceId = optionalToolString(input, 'sliceId', 'sowa_slice_status');
      const mainRoot = await resolveToolMainRoot(
        ctx,
        context,
        deps,
        'sowa_slice_status',
      );
      const request = {
        mainRoot,
        ...(sliceId !== undefined ? { sliceId } : {}),
        ...lifecycleExtrasFromDeps(deps),
      };
      const listStatusFn = resolveLifecycleFunction(deps, 'listStatus');
      const listed = await Promise.resolve(listStatusFn(request));
      const rows = Array.isArray(listed) ? listed : isPlainObject(listed) ? [listed] : [];
      if (sliceId !== undefined) {
        if (rows.length === 0) {
          throw new Error(`Slice "${sliceId}" does not exist`);
        }
        return { content: JSON.stringify(rows[0], null, 2) };
      }
      return { content: JSON.stringify(rows, null, 2) };
    } catch (err) {
      throw wrapSliceToolError(err, 'sowa_slice_status');
    }
  },
});

const buildSliceToolDefinitions = ({ ctx, deps }) => [
  createPlanAcceptToolDefinition({ ctx, deps }),
  createStartToolDefinition({ ctx, deps }),
  createSliceActionToolDefinition({
    ctx,
    deps,
    toolName: 'sowa_slice_resume',
    description:
      'Reattach this session to an active or aborted slice worktree and ensure its sandbox stack and portproxy rules are running.',
    lifecycleName: 'resumeSlice',
    actionLabel: 'resumed',
  }),
  createSliceActionToolDefinition({
    ctx,
    deps,
    toolName: 'sowa_slice_close',
    description:
      'Close an active slice after verification passes by fast-forward merging its branch and applying the configured teardown.',
    lifecycleName: 'closeSlice',
    actionLabel: 'closed',
  }),
  createSliceActionToolDefinition({
    ctx,
    deps,
    toolName: 'sowa_slice_abort',
    description:
      'Abort an active slice before verification without merging and apply the configured failed-slice teardown.',
    lifecycleName: 'abortSlice',
    actionLabel: 'aborted',
  }),
  createDiscardToolDefinition({ ctx, deps }),
  createSliceActionToolDefinition({
    ctx,
    deps,
    toolName: 'sowa_slice_recover',
    description:
      'Reconcile an interrupted slice transition idempotently from its persisted phase and cleanup checkpoints.',
    lifecycleName: 'recoverSlice',
    actionLabel: 'recovered',
  }),
  createStatusToolDefinition({ ctx, deps }),
];

/**
 * Register the slice lifecycle tools through the OpenCode V2 tool transform API.
 * Registration failures are isolated per tool; a missing tool API only warns.
 */
export async function registerSliceTools(ctx, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const logger = opts.logger ?? console;
  const deps = isPlainObject(opts.deps) ? opts.deps : {};
  if (!ctx?.tool || typeof ctx.tool.transform !== 'function') {
    logger.warn?.('[sowa] ctx.tool.transform is unavailable; skipping slice tool registration');
    return { registered: [] };
  }

  const registered = [];
  const definitions = buildSliceToolDefinitions({ ctx, deps });
  const transformResult = await ctx.tool.transform((draft) => {
    if (!draft || typeof draft.add !== 'function') {
      logger.warn?.('[sowa] tool draft API unsupported; skipped slice tool registration');
      return;
    }
    for (const definition of definitions) {
      try {
        draft.add(definition);
        registered.push(definition.name);
      } catch (err) {
        logger.error?.(
          `[sowa] slice tool "${definition.name}" rejected by host, skipping:`,
          err,
        );
      }
    }
  });

  const result = { registered };
  if (typeof transformResult === 'function') {
    result.dispose = transformResult;
  } else if (isPlainObject(transformResult) && typeof transformResult.dispose === 'function') {
    result.dispose = () => transformResult.dispose();
  }
  return result;
}

/**
 * Register the `sowa-init` slash command through the OpenCode V2 command
 * transform API. Missing host capabilities warn and skip registration.
 */
export async function registerInitCommand(ctx, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const logger = opts.logger ?? console;
  if (typeof ctx?.command?.transform !== 'function') {
    logger.warn?.(
      '[sowa] ctx.command.transform is unavailable; skipping sowa-init command registration',
    );
    return { registered: false };
  }
  if (typeof ctx?.session?.prompt !== 'function') {
    logger.warn?.(
      '[sowa] ctx.session.prompt is unavailable; skipping sowa-init command registration',
    );
    return { registered: false };
  }

  let registered = false;
  const execute = async (input) => {
    if (!isPlainObject(input) || !isNonEmptyString(input.sessionID)) {
      throw new Error('sowa-init requires a non-empty sessionID');
    }
    if (typeof ctx?.session?.prompt !== 'function') {
      throw new Error('sowa-init requires ctx.session.prompt');
    }
    const prompt = isPlainObject(input.prompt) ? input.prompt : {};
    let skills;
    if (Array.isArray(prompt.skills)) {
      skills = [...prompt.skills];
      const hasSkill = skills.some(
        (entry) =>
          entry !== null && typeof entry === 'object' && entry.id === SOWA_INIT_SKILL_ID,
      );
      if (!hasSkill) {
        skills.push({ id: SOWA_INIT_SKILL_ID });
      }
    } else {
      skills = [{ id: SOWA_INIT_SKILL_ID }];
    }
    await ctx.session.prompt({
      ...prompt,
      sessionID: input.sessionID,
      text: SOWA_INIT_PROMPT,
      skills,
      ...(input.delivery !== undefined ? { delivery: input.delivery } : {}),
    });
  };

  const definition = {
    name: SOWA_INIT_COMMAND_NAME,
    description: 'Configure SOWA in this project using the sowa-config skill',
    execute,
  };

  const transformResult = await ctx.command.transform((draft) => {
    if (!draft || typeof draft.add !== 'function') {
      logger.warn?.(
        `[sowa] command draft API unsupported; skipped "${SOWA_INIT_COMMAND_NAME}"`,
      );
      return;
    }
    try {
      draft.add(definition);
      registered = true;
    } catch (err) {
      logger.error?.(
        `[sowa] command "${SOWA_INIT_COMMAND_NAME}" rejected by host, skipping:`,
        err,
      );
    }
  });

  const result = { registered };
  if (typeof transformResult === 'function') {
    result.dispose = transformResult;
  } else if (isPlainObject(transformResult) && typeof transformResult.dispose === 'function') {
    result.dispose = () => transformResult.dispose();
  }
  return result;
}

const warnCompaction = (logger, message, err) => {
  const detail = err instanceof Error ? err.message : err === undefined ? '' : String(err);
  const line = detail ? `${message}: ${detail}` : message;
  try {
    if (logger && typeof logger.warn === 'function') {
      logger.warn(line);
    } else {
      console.warn(line);
    }
  } catch {
    // Logging must never break tool execution or event handling.
  }
};

export function buildCompactionDirective({
  mode,
  gate,
  autoStart,
  skipCompaction = false,
  stageId,
  sliceId,
  nextSliceId,
} = {}) {
  if (mode !== 'manual' && mode !== 'auto' && mode !== 'off') {
    throw new Error(
      `buildCompactionDirective requires mode manual, auto, or off; received "${mode}"`,
    );
  }
  if (gate !== 'plan_ready' && gate !== 'slice_pass') {
    throw new Error(
      `buildCompactionDirective requires gate plan_ready or slice_pass; received "${gate}"`,
    );
  }
  if (typeof skipCompaction !== 'boolean') {
    throw new Error('buildCompactionDirective requires skipCompaction to be a boolean');
  }

  if (gate === 'slice_pass') {
    const requireSingleLine = (value, name) => {
      if (typeof value !== 'string' || value.trim().length === 0 || /[\r\n]/.test(value)) {
        throw new Error(
          `buildCompactionDirective requires a non-empty single-line ${name} for gate slice_pass`,
        );
      }
      return value;
    };
    const stage = requireSingleLine(stageId, 'stageId');
    const slice = requireSingleLine(sliceId, 'sliceId');
    const nextSlice = requireSingleLine(nextSliceId, 'nextSliceId');
    const transition = `Slice ${slice} completed successfully in stage ${stage}; next is brainstorming and deep exploration of slice ${nextSlice}.`;
    if (mode === 'manual') {
      return `${transition} Compaction mode is manual: stop the current turn now and tell the owner to compact context manually, then wait for the owner's next message.`;
    }
    if (mode === 'off') {
      return `${transition} Compaction mode is off: proceed without mentioning compaction; finish the gate report, end the turn, and wait for the owner's next message.`;
    }
    return `${transition} Compaction mode is auto: SOWA will compact context automatically after this turn and then start a new turn to brainstorm and deeply explore next slice ${nextSlice}. Stop now: produce only the slice completion report, do not start brainstorming or any execution in this turn, and wait.`;
  }

  if (skipCompaction === true) {
    if (mode === 'manual') {
      return "Compaction is skipped for this 1-2 task plan: stop the current turn now, report the saved plan path, task count, and route, and wait for the owner's next message to start execution.";
    }
    if (mode === 'off') {
      return "Compaction mode is off: proceed without mentioning compaction; finish the gate report, end the turn, and wait for the owner's next message.";
    }
    if (autoStart === true) {
      return 'Compaction is skipped for this 1-2 task plan with automatic execution enabled: SOWA will start execution automatically in a new turn after this turn completes. In this turn only produce the stop-gate report and do not start execution now.';
    }
    return "Compaction is skipped for this 1-2 task plan: stop now, produce only the stop-gate report, end the turn, and wait for the owner's next instruction; no execution will start automatically.";
  }

  if (mode === 'manual') {
    return "Compaction mode is manual: stop the current turn now and tell the owner to compact context manually, then wait for the owner's next message.";
  }
  if (mode === 'off') {
    return "Compaction mode is off: proceed without mentioning compaction; finish the gate report, end the turn, and wait for the owner's next message.";
  }
  if (autoStart === true) {
    return 'Compaction mode is auto with automatic execution enabled: SOWA will compact context and then start execution automatically after this turn completes. In this turn only produce the stop-gate report and do not start execution now.';
  }
  return "Compaction mode is auto: SOWA will compact context automatically after this turn and before the next model call or waiting prompts. Stop now and wait for the owner's next instruction; no execution will start automatically.";
}

const CHILD_SESSION_DIRECTIVE =
  'SOWA sowa_compact is only for top-level workflow orchestration; child or subagent sessions cannot schedule compaction.';

const createCompactionToolDefinition = ({ ctx, controller, logger, useChildCache }) => ({
  name: COMPACTION_TOOL_NAME,
  description:
    'Evaluate the configured compaction policy at a SOWA workflow gate and return the mode-specific directive for the model.',
  options: { codemode: false },
  input: {
    type: 'object',
    properties: {
      gate: {
        type: 'string',
        enum: ['plan_ready', 'slice_pass'],
        description:
          'Workflow gate: plan_ready after saving a plan, or slice_pass after slice verification passes',
      },
      plan_path: {
        type: 'string',
        minLength: 1,
        description: 'Repository-relative plan path required for gate plan_ready',
      },
      stage_id: {
        type: 'string',
        minLength: 1,
        description: 'Stage id required for gate slice_pass',
      },
      slice_id: {
        type: 'string',
        minLength: 1,
        description: 'Completed slice id required for gate slice_pass',
      },
      next_slice_id: {
        type: 'string',
        minLength: 1,
        description: 'Next slice id in the same stage required for gate slice_pass',
      },
    },
    required: ['gate'],
    additionalProperties: false,
  },
  async execute(input, context) {
    assertToolInputObject(input, COMPACTION_TOOL_NAME);
    const gate = input.gate;
    if (gate !== 'plan_ready' && gate !== 'slice_pass') {
      throw new Error(
        `${COMPACTION_TOOL_NAME} requires "gate" to be "plan_ready" or "slice_pass"`,
      );
    }
    let planPathInput;
    let sliceContext = null;
    if (gate === 'slice_pass') {
      sliceContext = readSliceContext(input, COMPACTION_TOOL_NAME);
    } else {
      for (const key of SLICE_CONTEXT_FIELDS) {
        if (input[key] !== undefined) {
          throw new Error(
            `${COMPACTION_TOOL_NAME} rejects "${key}" for gate "plan_ready"; "${key}" is only valid for gate "slice_pass"`,
          );
        }
      }
      planPathInput = requireToolString(input, 'plan_path', COMPACTION_TOOL_NAME);
    }
    const sliceDirectiveFields =
      gate === 'slice_pass'
        ? {
            stageId: sliceContext.stageId,
            sliceId: sliceContext.sliceId,
            nextSliceId: sliceContext.nextSliceId,
          }
        : {};
    let skipCompaction = false;
    const sessionID = requireToolSessionId(context, COMPACTION_TOOL_NAME);

    const hasSessionGet = typeof ctx?.session?.get === 'function';
    const child = hasSessionGet
      ? await isChildSession(
          (id) => ctx.session.get({ sessionID: id }),
          sessionID,
          { useCache: useChildCache },
        )
      : false;
    if (child) {
      return { content: CHILD_SESSION_DIRECTIVE };
    }

    let directory;
    try {
      directory = await resolveSessionDirectory(ctx, sessionID);
    } catch (err) {
      warnCompaction(
        logger,
        `[sowa] failed to resolve session directory for ${COMPACTION_TOOL_NAME}; falling back to manual compaction`,
        err,
      );
      return {
        content: buildCompactionDirective({
          mode: 'manual',
          gate,
          autoStart: false,
          skipCompaction,
          ...sliceDirectiveFields,
        }),
      };
    }

    let resolved;
    try {
      resolved = resolvePolicyForDirectory(directory, { logger });
    } catch (err) {
      warnCompaction(
        logger,
        `[sowa] failed to resolve compaction policy for ${COMPACTION_TOOL_NAME}; falling back to manual compaction`,
        err,
      );
      return {
        content: buildCompactionDirective({
          mode: 'manual',
          gate,
          autoStart: false,
          skipCompaction,
          ...sliceDirectiveFields,
        }),
      };
    }
    if (
      !resolved ||
      typeof resolved !== 'object' ||
      resolved.fallback === true ||
      !resolved.policy ||
      typeof resolved.policy !== 'object'
    ) {
      return {
        content: buildCompactionDirective({
          mode: 'manual',
          gate,
          autoStart: false,
          skipCompaction,
          ...sliceDirectiveFields,
        }),
      };
    }

    const policy = resolved.policy;
    const mode = policy.mode === 'auto' || policy.mode === 'off' ? policy.mode : 'manual';
    const autoStart = policy.autoStart === true;

    let normalizedPlanPath;
    if (gate === 'plan_ready') {
      if (!isNonEmptyString(resolved.root)) {
        warnCompaction(
          logger,
          `[sowa] repository root is unavailable; ${COMPACTION_TOOL_NAME} falls back to manual behavior`,
        );
        return {
          content: buildCompactionDirective({
            mode: 'manual',
            gate,
            autoStart: false,
            skipCompaction,
          }),
        };
      }
      try {
        normalizedPlanPath = normalizePlanPath(resolved.root, planPathInput);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(`${COMPACTION_TOOL_NAME} rejected plan_path: ${detail}`);
      }
      const taskCount = countPlanTasks(resolved.root, normalizedPlanPath);
      if (taskCount === null) {
        warnCompaction(
          logger,
          `[sowa] failed to count plan tasks for ${COMPACTION_TOOL_NAME}; using the normal compaction path`,
        );
        skipCompaction = false;
      } else {
        skipCompaction = shouldSkipPlanCompaction(taskCount);
      }
    } else {
      if (!isNonEmptyString(resolved.root)) {
        warnCompaction(
          logger,
          `[sowa] repository root is unavailable; ${COMPACTION_TOOL_NAME} falls back to manual behavior`,
        );
        return {
          content: buildCompactionDirective({
            mode: 'manual',
            gate,
            autoStart: false,
            skipCompaction,
            ...sliceDirectiveFields,
          }),
        };
      }
      const framingPath = `docs/superpowers/stages/${sliceContext.stageId}-framing.md`;
      try {
        normalizeRepositoryFilePath(resolved.root, framingPath, 'Stage framing path');
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(`${COMPACTION_TOOL_NAME} rejected stage_id: ${detail}`);
      }
    }

    if (mode === 'manual' || mode === 'off') {
      return {
        content: buildCompactionDirective({
          mode,
          gate,
          autoStart,
          skipCompaction,
          ...sliceDirectiveFields,
        }),
      };
    }

    if (!controller || typeof controller.canAutomate !== 'function' || !controller.canAutomate()) {
      warnCompaction(
        logger,
        `[sowa] automatic compaction capabilities are unavailable; ${COMPACTION_TOOL_NAME} falls back to manual behavior`,
      );
      return {
        content: buildCompactionDirective({
          mode: 'manual',
          gate,
          autoStart: false,
          skipCompaction,
          ...sliceDirectiveFields,
        }),
      };
    }

    try {
      controller.registerGate({
        sessionID,
        gate,
        ...(gate === 'plan_ready'
          ? { planPath: normalizedPlanPath, skipCompaction }
          : {
              stageId: sliceContext.stageId,
              sliceId: sliceContext.sliceId,
              nextSliceId: sliceContext.nextSliceId,
            }),
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`${COMPACTION_TOOL_NAME} failed to record pending gate: ${detail}`);
    }

    return {
      content: buildCompactionDirective({
        mode: 'auto',
        gate,
        autoStart,
        skipCompaction,
        ...sliceDirectiveFields,
      }),
    };
  },
});

/**
 * Register the direct `sowa_compact` tool through the OpenCode V2 tool
 * transform API. Registration failures are isolated and never break setup.
 */
export async function registerCompactionTool(ctx, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const logger = opts.logger ?? console;
  const useChildCache = opts.useChildCache ?? true;
  const controller =
    opts.controller ??
    createCompactionController({
      ctx,
      logger,
      ...(typeof opts.resolvePolicy === 'function' ? { resolvePolicy: opts.resolvePolicy } : {}),
      ...(typeof opts.now === 'function' ? { now: opts.now } : {}),
      ...(opts.ttlMs !== undefined ? { ttlMs: opts.ttlMs } : {}),
      ...(opts.maxEntries !== undefined ? { maxEntries: opts.maxEntries } : {}),
    });

  if (!ctx?.tool || typeof ctx.tool.transform !== 'function') {
    logger.warn?.('[sowa] ctx.tool.transform is unavailable; skipping compaction tool registration');
    return { registered: false };
  }

  const definition = createCompactionToolDefinition({
    ctx,
    controller,
    logger,
    useChildCache,
  });

  let registered = false;
  let transformResult;
  try {
    transformResult = await ctx.tool.transform((draft) => {
      if (!draft || typeof draft.add !== 'function') {
        logger.warn?.('[sowa] tool draft API unsupported; skipped compaction tool registration');
        return;
      }
      try {
        draft.add(definition);
        registered = true;
      } catch (err) {
        logger.error?.(
          `[sowa] compaction tool "${COMPACTION_TOOL_NAME}" rejected by host, skipping:`,
          err,
        );
      }
    });
  } catch (err) {
    logger.error?.('[sowa] compaction tool registration failed:', err);
    return { registered: false };
  }

  const result = { registered };
  if (typeof transformResult === 'function') {
    result.dispose = transformResult;
  } else if (isPlainObject(transformResult) && typeof transformResult.dispose === 'function') {
    result.dispose = () => transformResult.dispose();
  }
  return result;
}

const getEventStreamIterator = (stream) => {
  if (!stream || (typeof stream !== 'object' && typeof stream !== 'function')) return null;
  if (typeof stream[Symbol.asyncIterator] === 'function') return stream[Symbol.asyncIterator]();
  if (typeof stream[Symbol.iterator] === 'function') return stream[Symbol.iterator]();
  if (typeof stream.next === 'function') return stream;
  return null;
};

/**
 * Start consuming filtered compaction events from `ctx.event.subscribe`.
 * Returns a handle that aborts the subscription and stops the loop.
 */
export function startCompactionEvents(ctx, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const controller = opts.controller;
  const logger = opts.logger ?? console;
  const abortController = new AbortController();
  let stopped = false;
  let active = false;
  let iterator = null;

  const setControllerActive = (value) => {
    try {
      if (controller && typeof controller.setSubscriptionActive === 'function') {
        controller.setSubscriptionActive(value);
      }
    } catch (err) {
      logger.error?.('[sowa] failed to update compaction subscription state:', err);
    }
  };

  const abortSignal = () => {
    try {
      abortController.abort();
    } catch {
      // Aborting must not throw into cleanup paths.
    }
  };

  const stop = () => {
    const alreadyStopped = stopped;
    stopped = true;
    active = false;
    abortSignal();
    if (!alreadyStopped && iterator && typeof iterator.return === 'function') {
      try {
        Promise.resolve(iterator.return()).catch(() => {});
      } catch {
        // Iterator cleanup failures are isolated.
      }
    }
    setControllerActive(false);
  };

  const subscribe = ctx?.event?.subscribe;
  if (typeof subscribe !== 'function') {
    warnCompaction(
      logger,
      '[sowa] ctx.event.subscribe is unavailable; automatic compaction disabled',
    );
    setControllerActive(false);
    return { stop: abortSignal, active: () => false };
  }

  let stream;
  try {
    stream = subscribe.call(ctx.event, {
      types: [...COMPACTION_EVENT_TYPES],
      signal: abortController.signal,
    });
  } catch (err) {
    warnCompaction(
      logger,
      '[sowa] compaction event subscription failed; automatic compaction disabled',
      err,
    );
    setControllerActive(false);
    return { stop: abortSignal, active: () => false };
  }

  const isThenable = Boolean(stream && typeof stream.then === 'function');
  if (!isThenable && !getEventStreamIterator(stream)) {
    warnCompaction(
      logger,
      '[sowa] compaction event subscription returned no event stream; automatic compaction disabled',
    );
    setControllerActive(false);
    return { stop: abortSignal, active: () => false };
  }

  active = true;
  setControllerActive(true);

  const deactivate = (message, err) => {
    if (stopped) return;
    stopped = true;
    active = false;
    if (message) warnCompaction(logger, message, err);
    setControllerActive(false);
  };

  const consume = async (resolvedStream) => {
    if (stopped) return;
    const nextIterator = getEventStreamIterator(resolvedStream);
    if (!nextIterator) {
      deactivate(
        '[sowa] compaction event subscription returned no event stream; automatic compaction disabled',
      );
      return;
    }
    iterator = nextIterator;

    while (!stopped) {
      let step;
      try {
        step = await iterator.next();
      } catch (err) {
        if (stopped || abortController.signal.aborted) break;
        deactivate(
          '[sowa] compaction event subscription failed; automatic compaction disabled',
          err,
        );
        return;
      }
      if (stopped) break;
      if (!step || step.done) break;
      try {
        if (controller && typeof controller.handleEvent === 'function') {
          controller.handleEvent(step.value);
        }
      } catch (err) {
        warnCompaction(logger, '[sowa] compaction event handling failed', err);
      }
    }

    if (!stopped) {
      stopped = true;
      active = false;
      setControllerActive(false);
    }
  };

  Promise.resolve(stream).then(consume, (err) => {
    deactivate(
      '[sowa] compaction event subscription failed; automatic compaction disabled',
      err,
    );
  });

  return {
    stop,
    active: () => active,
  };
}

const readPromptHookSessionId = (event) => {
  for (const candidate of [
    event?.sessionID,
    event?.sessionId,
    event?.session?.id,
    event?.data?.sessionID,
    event?.data?.session?.id,
  ]) {
    if (isNonEmptyString(candidate)) return candidate;
  }
  return null;
};

const createPromptCancellationHook = ({ controller, logger = console }) => async (event) => {
  try {
    const sessionId = readPromptHookSessionId(event);
    if (!sessionId) return;
    if (controller && typeof controller.cancelPending === 'function') {
      controller.cancelPending(sessionId, 'owner prompt admitted');
    }
  } catch (err) {
    logger.error?.('[sowa] prompt hook failed:', err);
  }
};

const readGuardSessionId = (event) => {
  for (const candidate of [event?.sessionID, event?.session?.id]) {
    if (isNonEmptyString(candidate)) return candidate;
  }
  return null;
};

const readGuardLocationDirectory = (value) => {
  const directory = value?.location?.directory;
  return isNonEmptyString(directory) ? directory : null;
};

const resolveGuardProjectRoots = (ctx, event, deps) => {
  const candidates = [];
  if (isNonEmptyString(deps?.projectRoot)) {
    candidates.push(async () => deps.projectRoot);
  }
  if (isNonEmptyString(deps?.cwd)) {
    candidates.push(async () => deps.cwd);
  }

  const sessionId = readGuardSessionId(event);
  if (sessionId) {
    candidates.push(async () =>
      resolveRepositoryRoot(await resolveSessionDirectory(ctx, sessionId)),
    );
  }

  const ctxDirectory = readGuardLocationDirectory(ctx);
  if (ctxDirectory) {
    candidates.push(async () => resolveRepositoryRoot(ctxDirectory));
  }

  const eventDirectory = readGuardLocationDirectory(event);
  if (eventDirectory) {
    candidates.push(async () => resolveRepositoryRoot(eventDirectory));
  }

  return candidates;
};

const resolveGuardMainRoot = async (ctx, event, deps) => {
  if (isNonEmptyString(deps?.mainRoot)) return path.resolve(deps.mainRoot);

  for (const resolveProjectRoot of resolveGuardProjectRoots(ctx, event, deps)) {
    try {
      const projectRoot = await resolveProjectRoot();
      if (typeof deps?.mainRoot === 'function') {
        const raw = await Promise.resolve(deps.mainRoot(projectRoot));
        return validateMainRootValue(raw, 'deps.mainRoot');
      }
      if (typeof deps?.resolveMainRoot === 'function') {
        const raw = await Promise.resolve(deps.resolveMainRoot(projectRoot));
        return validateMainRootValue(raw, 'deps.resolveMainRoot');
      }
      const raw = await Promise.resolve(gitModule.resolveMainRoot(projectRoot));
      return validateMainRootValue(raw, 'git resolveMainRoot');
    } catch {
      // A failed candidate resolution falls through to the next root.
    }
  }

  return null;
};

const createGuardSessionAdapter = (ctx, deps) => {
  if (
    isPlainObject(deps?.sessionController) &&
    typeof deps.sessionController.getDirectory === 'function' &&
    typeof deps.sessionController.move === 'function'
  ) {
    return deps.sessionController;
  }
  if (
    deps?.session &&
    typeof deps.session.getDirectory === 'function' &&
    typeof deps.session.move === 'function'
  ) {
    return deps.session;
  }
  if (deps?.session && typeof deps.session === 'object') {
    return createSessionController({
      ...(isPlainObject(ctx) ? ctx : {}),
      session: deps.session,
    });
  }
  return createSessionController(ctx);
};

const isSessionBoundToSlice = async ({ mainRoot, sessionId, deps }) => {
  if (typeof deps?.isSessionBound === 'function') {
    return Boolean(await Promise.resolve(deps.isSessionBound({ mainRoot, sessionId })));
  }

  let commonDir = deps?.commonDir;
  if (!isNonEmptyString(commonDir)) {
    const getCommonDirFn =
      typeof deps?.getGitCommonDir === 'function'
        ? deps.getGitCommonDir
        : gitModule.getGitCommonDir;
    try {
      commonDir = await Promise.resolve(getCommonDirFn(mainRoot));
    } catch {
      return false;
    }
  }
  if (!isNonEmptyString(commonDir)) return false;

  const resolvePathsFn =
    typeof deps?.resolveStatePaths === 'function'
      ? deps.resolveStatePaths
      : stateModule.resolveStatePaths;
  const paths = await Promise.resolve(resolvePathsFn(mainRoot, { commonDir }));
  const listSlicesFn =
    typeof deps?.listSlices === 'function'
      ? deps.listSlices
      : isPlainObject(deps?.lifecycle) && typeof deps.lifecycle.listSlices === 'function'
        ? deps.lifecycle.listSlices
        : stateModule.listSlices;
  const records = await Promise.resolve(listSlicesFn(paths));
  if (!Array.isArray(records)) return false;
  return records.some((record) => {
    if (!isPlainObject(record)) return false;
    if (record.sessionId === sessionId) return true;
    return (
      isPlainObject(record.pendingMove) && record.pendingMove.sessionId === sessionId
    );
  });
};

/**
 * Create a session hook guard that validates a bound session boundary before
 * generation continues and throws blocking errors without swallowing them.
 */
export function createSliceGuard({ ctx, logger = console, deps = {} } = {}) {
  const guardDeps = isPlainObject(deps) ? deps : {};

  return async (event) => {
    const sessionId = readGuardSessionId(event);
    if (!sessionId) return;

    const mainRoot = await resolveGuardMainRoot(ctx, event, guardDeps);
    if (!mainRoot) return;

    const bound = await isSessionBoundToSlice({
      mainRoot,
      sessionId,
      deps: guardDeps,
    });
    if (!bound) return;

    const session = createGuardSessionAdapter(ctx, guardDeps);
    let directory;
    try {
      directory = await Promise.resolve(session.getDirectory(sessionId));
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Slice session guard blocked session "${sessionId}": cannot read the session directory (${detail}). Resolve the session lookup or run slice recover.`,
      );
    }
    if (!isNonEmptyString(directory)) {
      throw new Error(
        `Slice session guard blocked session "${sessionId}": the session directory is unavailable. Resolve the session directory or run slice recover.`,
      );
    }

    const handleBoundaryFn =
      isPlainObject(guardDeps.lifecycle) &&
      typeof guardDeps.lifecycle.handleSessionBoundary === 'function'
        ? guardDeps.lifecycle.handleSessionBoundary
        : typeof guardDeps.handleSessionBoundary === 'function'
          ? guardDeps.handleSessionBoundary
          : lifecycleModule.handleSessionBoundary;
    const request = {
      mainRoot,
      sessionId,
      directory,
      env: guardDeps.env,
      stateHome: guardDeps.stateHome,
      session,
      deps: guardDeps.lifecycleDeps,
    };

    let result;
    try {
      result = await Promise.resolve(handleBoundaryFn(request));
    } catch (err) {
      throw err instanceof Error ? err : new Error(String(err));
    }
    if (isPlainObject(result) && isNonEmptyString(result.blocked)) {
      throw new Error(result.blocked);
    }
  };
}

const createUnavailableCompactionController = () => ({
  setSubscriptionActive() {},
  canAutomate() {
    return false;
  },
  registerGate() {
    throw new Error('compaction controller is unavailable');
  },
  cancelPending() {
    return false;
  },
  handleEvent() {},
  inspect() {
    return null;
  },
  size() {
    return 0;
  },
  dispose() {},
});

const isSkillListed = (result, skillId) => {
  const skills = Array.isArray(result)
    ? result
    : Array.isArray(result?.data)
      ? result.data
      : [];
  return skills.some(
    (skill) =>
      skill !== null &&
      typeof skill === 'object' &&
      skill.id === skillId,
  );
};

const hasRegisteredSkill = async (ctx, skillRegistration, skillId) => {
  if (
    Array.isArray(skillRegistration?.registered) &&
    skillRegistration.registered.includes(skillId)
  ) {
    return true;
  }
  if (typeof ctx?.skill?.list !== 'function') return false;
  try {
    return isSkillListed(await ctx.skill.list(), skillId);
  } catch {
    return false;
  }
};

const resolveSetupProjectRoot = (ctx, options) => {
  if (isPlainObject(options) && isNonEmptyString(options.projectRoot)) {
    return options.projectRoot;
  }
  const locationDirectory = ctx?.location?.directory;
  if (isNonEmptyString(locationDirectory)) return locationDirectory;
  return null;
};

/**
 * OpenCode V2 plugin setup entry point.
 */
export async function setup(ctx, options = {}) {
  // Ignore V1-shaped contexts that do not expose the V2 session hook API.
  if (!ctx?.session || typeof ctx.session.hook !== 'function') {
    return;
  }

  const logger = options.logger ?? console;
  const agentsDir = options.agentsDir ?? DEFAULT_AGENTS_DIR;
  const workflowPath = options.workflowPath ?? DEFAULT_WORKFLOW_PATH;
  const sowaRoot = options.sowaRoot ?? __dirname;
  const skillsDir = options.skillsDir ?? DEFAULT_SKILLS_DIR;
  const deps = isPlainObject(options.deps) ? options.deps : {};

  const setupProjectRoot = resolveSetupProjectRoot(ctx, options);
  let shellTimeoutPolicy = DEFAULT_SHELL_TIMEOUT_POLICY;
  try {
    shellTimeoutPolicy = loadShellTimeoutPolicy(setupProjectRoot, { logger });
  } catch (err) {
    warnCompaction(
      logger,
      '[sowa] failed to resolve subagent shell timeout policy; using the default policy',
      err,
    );
    shellTimeoutPolicy = DEFAULT_SHELL_TIMEOUT_POLICY;
  }

  try {
    const agents = loadAgents(agentsDir, { sowaRoot, shellTimeoutPolicy });
    await registerAgents(ctx, agents, { logger });
  } catch (err) {
    logger.error('[sowa] agent registration failed:', err);
  }

  let skillRegistration = { registered: [] };
  let skillWatcher = { stop() {} };
  try {
    let loadedSkills = [];
    const loadCurrentSkills = () => {
      try {
        loadedSkills = loadSkills(skillsDir, { sowaRoot });
      } catch (err) {
        logger.error?.(
          '[sowa] skill loading failed; keeping previously loaded skills:',
          err,
        );
      }
      return loadedSkills;
    };
    skillRegistration = await registerSkills(ctx, loadCurrentSkills, { logger });
    skillWatcher = watchSkills(ctx, {
      skillsDir,
      logger,
      debounceMs: options.skillWatchDebounceMs,
      watch: options.watchSkills,
    });
  } catch (err) {
    logger.error('[sowa] skill registration failed:', err);
  }

  let initCommandRegistration = { registered: false };
  if (await hasRegisteredSkill(ctx, skillRegistration, SOWA_INIT_SKILL_ID)) {
    try {
      initCommandRegistration = await registerInitCommand(ctx, { logger });
    } catch (err) {
      logger.error('[sowa] sowa-init command registration failed:', err);
    }
  } else {
    logger.warn?.(
      '[sowa] sowa-config skill is unavailable; skipping sowa-init command registration',
    );
  }

  try {
    await registerSliceTools(ctx, { sowaRoot, logger, deps });
  } catch (err) {
    logger.error('[sowa] slice tool registration failed:', err);
  }

  const controller = (() => {
    try {
      return createCompactionController({ ctx, logger });
    } catch (err) {
      logger.error('[sowa] compaction controller creation failed:', err);
      return createUnavailableCompactionController();
    }
  })();
  let compactionTool = { registered: false };
  try {
    compactionTool = await registerCompactionTool(ctx, {
      logger,
      controller,
      useChildCache: options.useChildCache ?? true,
    });
  } catch (err) {
    logger.error('[sowa] compaction tool registration failed:', err);
  }

  const subscription = startCompactionEvents(ctx, { controller, logger });

  const bootstrapHook = createBootstrapHook({
    ctx,
    getBootstrap: () => loadWorkflowBootstrap(workflowPath, { sowaRoot }),
    useChildCache: options.useChildCache ?? true,
    logger,
  });

  let guard = null;
  try {
    guard = createSliceGuard({ ctx, logger, deps });
  } catch (err) {
    logger.error('[sowa] slice session guard creation failed:', err);
  }

  const hook = async (event) => {
    if (guard) await guard(event);
    await bootstrapHook(event);
  };

  for (const hookName of SESSION_HOOK_NAMES) {
    try {
      await ctx.session.hook(hookName, hook);
    } catch (err) {
      logger.error(`[sowa] session hook registration failed (${hookName}):`, err);
    }
  }

  const promptHook = createPromptCancellationHook({ controller, logger });
  try {
    await ctx.session.hook('prompt', promptHook);
  } catch (err) {
    logger.error('[sowa] session hook registration failed (prompt):', err);
  }

  return () => {
    try {
      skillWatcher.stop();
    } catch (err) {
      logger.error('[sowa] skills watcher cleanup failed:', err);
    }
    try {
      subscription.stop();
    } catch (err) {
      logger.error('[sowa] compaction event subscription cleanup failed:', err);
    }
    try {
      controller.dispose();
    } catch (err) {
      logger.error('[sowa] compaction controller cleanup failed:', err);
    }
    try {
      if (compactionTool && typeof compactionTool.dispose === 'function') {
        compactionTool.dispose();
      }
    } catch (err) {
      logger.error('[sowa] compaction tool cleanup failed:', err);
    }
    try {
      if (
        initCommandRegistration &&
        typeof initCommandRegistration.dispose === 'function'
      ) {
        const disposal = initCommandRegistration.dispose();
        if (disposal && typeof disposal.then === 'function') {
          Promise.resolve(disposal).catch((err) => {
            logger.error('[sowa] sowa-init command registration cleanup failed:', err);
          });
        }
      }
    } catch (err) {
      logger.error('[sowa] sowa-init command registration cleanup failed:', err);
    }
    try {
      if (skillRegistration && typeof skillRegistration.dispose === 'function') {
        const disposal = skillRegistration.dispose();
        if (disposal && typeof disposal.then === 'function') {
          Promise.resolve(disposal).catch((err) => {
            logger.error('[sowa] skill registration cleanup failed:', err);
          });
        }
      }
    } catch (err) {
      logger.error('[sowa] skill registration cleanup failed:', err);
    }
  };
}

export default {
  id: 'sowa',
  setup,
};
