/**
 * SOWA (Superpowers OpenCode Workflow Agents) — OpenCode V2 plugin.
 *
 * Pure ESM JavaScript with zero runtime dependencies.
 * Registers six workflow subagents via `ctx.agent.transform` and injects the
 * workflow bootstrap into top-level sessions via `ctx.session.hook` on
 * `context`, `compaction`, and `generate` so prefix caching stays aligned.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_AGENTS_DIR = path.join(__dirname, 'agents');
const DEFAULT_WORKFLOW_PATH = path.join(__dirname, 'rules', 'workflow.md');

export const BOOTSTRAP_MARKER = '<!-- sowa:workflow-bootstrap -->';
export const SESSION_HOOK_NAMES = ['context', 'compaction', 'generate'];

const CHILD_SESSION_CACHE_MAX = 512;
const _childSessionCache = new Map();
const _bootstrapCache = new Map();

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
 * Load all `*.md` agent definitions from `agentsDir` in deterministic order.
 */
export function loadAgents(agentsDir = DEFAULT_AGENTS_DIR) {
  if (!fs.existsSync(agentsDir)) return [];

  return fs
    .readdirSync(agentsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => {
      const id = entry.name.slice(0, -3);
      const raw = fs.readFileSync(path.join(agentsDir, entry.name), 'utf8');
      return parseAgentMarkdown(raw, id);
    });
}

/**
 * Load and cache the workflow bootstrap string wrapped in a stable marker.
 */
export function loadWorkflowBootstrap(workflowPath = DEFAULT_WORKFLOW_PATH) {
  if (_bootstrapCache.has(workflowPath)) {
    return _bootstrapCache.get(workflowPath);
  }
  if (!fs.existsSync(workflowPath)) {
    _bootstrapCache.set(workflowPath, null);
    return null;
  }
  const body = fs.readFileSync(workflowPath, 'utf8').trim();
  const bootstrap = body ? `${BOOTSTRAP_MARKER}\n${body}` : null;
  _bootstrapCache.set(workflowPath, bootstrap);
  return bootstrap;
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

  try {
    const agents = loadAgents(agentsDir);
    await registerAgents(ctx, agents, { logger });
  } catch (err) {
    logger.error('[sowa] agent registration failed:', err);
  }

  const hook = createBootstrapHook({
    ctx,
    getBootstrap: () => loadWorkflowBootstrap(workflowPath),
    useChildCache: options.useChildCache ?? true,
    logger,
  });

  for (const hookName of SESSION_HOOK_NAMES) {
    try {
      await ctx.session.hook(hookName, hook);
    } catch (err) {
      logger.error(`[sowa] session hook registration failed (${hookName}):`, err);
    }
  }
}

export default {
  id: 'sowa',
  setup,
};
