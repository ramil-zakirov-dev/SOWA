#!/usr/bin/env node
/**
 * Contract guard for SOWA agent and skill definitions and workflow rules.
 * Checks frontmatter integrity, required report sections, isolation and
 * compaction contract tokens, and guards against hardcoded model names,
 * personal paths, or stale per-slice AGENTS.md rules.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseAgentMarkdown, parseSkillMarkdown } from '../index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const EXPECTED_AGENTS = {
  'stage-framer': ['## Verdict', '## Codebase seams', '## Blocking decisions', '## Proposed framing', '## Evidence'],
  'stage-framing-reviewer': ['## Verdict', '## Fresh-context read', '## Gaps', '## Evidence'],
  'spec-reviewer': ['## Blocking', '## Minor', '## Questions'],
  'pipeline-auditor': ['## Verdict', '## Pipeline', '## Gaps', '## Proposed section', '## Questions'],
  'plan-executor': ['## Changed', '## Verification', '## Deviations', '## Blockers'],
  'task-verifier': ['## Verdict', '## Blocking', '## Minor', '## Evidence'],
  'slice-verifier': ['## Verdict', '## Acceptance criteria', '## Integration', '## Blocking', '## Minor', '## Not verified', '## Evidence'],
};

const FORBIDDEN_PATTERNS = [
  { name: 'hardcoded model frontmatter', regex: /^model\s*:/m },
  { name: 'hardcoded provider slug', regex: /\bopencode-go\// },
  { name: 'Windows user path', regex: /[A-Za-z]:\\Users\\/ },
  { name: 'macOS user path', regex: /\/Users\/[A-Za-z0-9._-]+\// },
];

const WORKFLOW_CONTRACT_TOKENS = [
  '## Verification Plan',
  'in-place',
  'no changes',
  'initial section',
];

const WORKFLOW_COMPACTION_TOKENS = [
  'sowa_compact',
  'plan_ready',
  'slice_pass',
  'stage_id',
  'slice_id',
  'next_slice_id',
  'docs/superpowers/stages/',
];

const WORKFLOW_ISOLATION_TOKENS = [
  '{{SOWA_CLI}}',
  'sowa_plan_accept',
  'plan accept',
  'sowa_slice_start',
  'sowa_slice_resume',
  'sowa_slice_close',
  'sowa_slice_abort',
  'sowa_slice_discard',
  'sowa_slice_recover',
  'sowa_slice_status',
  'slice exec',
  '.worktrees/<slice-id>',
  "dirty beyond the current slice's new untracked spec and plan",
  'only after `slice-verifier` returns `PASS`',
  'no isolation tool has side effects',
];

const AGENT_ISOLATION_TOKENS = {
  'plan-executor': ['{{SOWA_CLI}}', 'slice exec'],
  'task-verifier': ['{{SOWA_CLI}}', 'slice exec'],
  'slice-verifier': ['{{SOWA_CLI}}', 'slice exec'],
};

export const SKILL_REQUIRED_TOKENS = [
  '{{SOWA_CLI}}',
  'config validate',
  '.sowa/config.json',
  'references/schema.md',
  'references/assessment.md',
  'explicit confirmation',
  'references missing environment variable',
  'subagents.shell_timeout',
  'full-enablement target',
  'enablement spec',
  'automatic compose derivation',
  'supported compose subset',
  '.sowa-compose.generated.yml',
  'fail closed',
  'original compose',
  'never committed',
  'SOWA_HOST_PORT_*',
  'COMPOSE_PROJECT_NAME',
  'LOOPBACK_IP',
  'sandbox.pre_start',
  'sandbox.allow_mutable_images',
];

const SKILL_REFERENCE_FILES = ['references/schema.md', 'references/assessment.md'];

export const SKILL_REFERENCE_REQUIRED_TOKENS = {
  'references/schema.md': [
    '1-2 task plan',
    'compaction is skipped',
    'subagents.shell_timeout',
    'max_timeout_ms',
    'default_timeout_ms',
    '3600000',
    'first matching rule',
    'background: true',
    'setup',
    'automatic compose derivation',
    'supported compose subset',
    '.sowa-compose.generated.yml',
    'info/exclude',
    'container_name',
    'original compose',
    'never committed',
    'SOWA_HOST_PORT_*',
    'COMPOSE_PROJECT_NAME',
    'LOOPBACK_IP',
    'COMPOSE_PATH_INVALID',
    'COMPOSE_FILE_MISSING',
    'COMPOSE_READ_FAILED',
    'COMPOSE_NOT_TRACKED',
    'COMPOSE_UNSUPPORTED_KEY',
    'COMPOSE_LOOPBACK_IP',
    'COMPOSE_UNSUPPORTED_SYNTAX',
    'COMPOSE_UNSUPPORTED_PORT',
    'COMPOSE_UDP_UNSUPPORTED',
    'COMPOSE_INVALID_TOKEN',
    'COMPOSE_PORT_RANGE',
    'COMPOSE_INVALID_CONTAINER_NAME',
    'COMPOSE_DOTENV_MANAGED_KEY',
    'COMPOSE_DOTENV_READ_FAILED',
    'COMPOSE_PORTS_MISMATCH',
    'COMPOSE_DERIVED_PATH_CONFLICT',
    'COMPOSE_DERIVED_REGENERATION_FAILED',
    'COMPOSE_DERIVED_WRITE_FAILED',
    'COMPOSE_DERIVED_NOT_IGNORED',
    'GIT_LOCAL_EXCLUDE_FAILED',
    'sandbox.pre_start',
    'sandbox.allow_mutable_images',
    'SANDBOX_PRE_START_FAILED',
    'SANDBOX_IMAGE_POLICY_VIOLATION',
    'sh -lc',
    'effective compose',
    'literal',
    'dynamic',
    'unsupported',
  ],
  'references/assessment.md': [
    '1-2 task plan',
    'compaction is skipped',
    'subagents.shell_timeout',
    'max_timeout_ms',
    'default_timeout_ms',
    'background: true',
    'worktree.enabled: true',
    'sandbox.enabled: true',
    'compaction.mode: "auto"',
    'execution.auto_start: true',
    'full-enablement target',
    'automatic compose derivation',
    'supported compose subset',
    '.sowa-compose.generated.yml',
    'info/exclude',
    'original compose',
    'never committed',
    'SOWA_HOST_PORT_*',
    'COMPOSE_PROJECT_NAME',
    'LOOPBACK_IP',
    'COMPOSE_DOTENV_MANAGED_KEY',
    'COMPOSE_DERIVED_PATH_CONFLICT',
    'sandbox.pre_start',
    'sandbox.allow_mutable_images',
    'SANDBOX_IMAGE_POLICY_VIOLATION',
  ],
};

export const COMPOSE_DOC_FORBIDDEN_PHRASES = [
  'reserved .env',
  'reserved `.env`',
  'remove reserved',
  'removal of reserved',
  'host ports must be published as exact TCP tokens',
  'TCP host ports use exact',
  'UDP port lines using SOWA host-port tokens',
  'no UDP host-port tokens',
  'UDP lines with SOWA host-port tokens',
  'publishes host ports as',
  'preconditions such as tracked files, compose tokens',
  'compose port tokens',
  'compose files and tokens',
  'migrate compose tokens',
  'migrate host ports',
  'rewrite host ports as SOWA tokens',
  'rewrite host ports into SOWA tokens',
  'no reserved keys in an adjacent',
  'must not declare `LOOPBACK_IP`',
];

export const SKILL_FORBIDDEN_PHRASES = {
  'SKILL.md': [
    'write only `.sowa/config.json`',
    'do not edit `.gitignore`',
    'whether to enable worktree isolation and sandbox',
    ...COMPOSE_DOC_FORBIDDEN_PHRASES,
  ],
  'references/schema.md': [...COMPOSE_DOC_FORBIDDEN_PHRASES],
  'references/assessment.md': [
    'Start from safe defaults',
    'keep sandbox disabled and explain the prerequisites',
    ...COMPOSE_DOC_FORBIDDEN_PHRASES,
  ],
};

export const STAGE_FRAMING_CAPTURE_REQUIRED_TOKENS = [
  'docs/superpowers/stages/<stage-id>-framing.md',
  'stage-framer',
  'fresh-context',
  'fresh-context reviewer',
  'stage-framing-reviewer',
  'conversation',
  'owner-delegated',
  'rejected',
  'non-goals',
  'Revision Log',
  'Not verified',
  'seams',
];

export const SPEC_REVIEW_TRIAGE_REQUIRED_TOKENS = [
  'spec-reviewer',
  'R<round>/<id>',
  'already_answered',
  'self_resolvable',
  'owner_blocker',
  'Auto-Resolved / Architect Calls',
  'independent of brainstorming history',
  'prompt-level',
  'Minor',
  'fallback',
  'nothing important left',
  'pipeline-auditor',
];

export const WORKFLOW_SPEC_REVIEW_TOKENS = [
  'spec-review-triage',
  'R<round>/<id>',
  'already_answered',
  'self_resolvable',
  'owner_blocker',
  'Auto-Resolved / Architect Calls',
  'Delta Re-check Mode',
  'independent of brainstorming history',
  'superpowers:brainstorming',
  'User Review Gate',
  'HARD-GATE',
  'when execution waits for owner approval',
  'when automatic execution is enabled',
];

export const AGENT_SPEC_REVIEW_TOKENS = [
  'Delta Re-check Mode',
  'R<round>/<id>',
  'Re-evaluate',
  'already_answered',
  'self_resolvable',
  'independent of brainstorming history',
  'nothing important left',
];

const SKILL_CONTRACTS = {
  'sowa-config': {
    requiredTokens: SKILL_REQUIRED_TOKENS,
    referenceFiles: SKILL_REFERENCE_FILES,
    referenceRequiredTokens: SKILL_REFERENCE_REQUIRED_TOKENS,
    forbiddenPhrases: SKILL_FORBIDDEN_PHRASES,
  },
  'spec-review-triage': {
    requiredTokens: SPEC_REVIEW_TRIAGE_REQUIRED_TOKENS,
    referenceFiles: [],
    referenceRequiredTokens: {},
    forbiddenPhrases: {},
  },
  'stage-framing-capture': {
    requiredTokens: STAGE_FRAMING_CAPTURE_REQUIRED_TOKENS,
    referenceFiles: [],
    referenceRequiredTokens: {},
    forbiddenPhrases: {},
  },
};

const EXPECTED_SKILLS = Object.keys(SKILL_CONTRACTS).sort();

const normalizeWhitespace = (text) => text.replace(/\s+/g, ' ').trim();

const checkTextHygiene = (errors, relPath, text) => {
  for (const rule of FORBIDDEN_PATTERNS) {
    if (rule.regex.test(text)) {
      errors.push(`${relPath}: forbidden ${rule.name}`);
    }
  }
};

const listFilesRecursive = (dir) => {
  const files = [];
  const walk = (current) => {
    const entries = fs
      .readdirSync(current, { withFileTypes: true })
      .sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        files.push(fullPath);
      }
    }
  };
  walk(dir);
  return files;
};

export function checkContracts({ root = ROOT } = {}) {
  const rootDir = path.resolve(root);
  const agentsDir = path.join(rootDir, 'agents');
  const workflowPath = path.join(rootDir, 'rules', 'workflow.md');
  const errors = [];

  // 1. Agents directory matches expected set and contracts
  if (!fs.existsSync(agentsDir)) {
    errors.push('agents/: directory missing');
  } else {
    const actualFiles = fs
      .readdirSync(agentsDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
      .map((entry) => entry.name.slice(0, -3))
      .sort();

    const expectedIds = Object.keys(EXPECTED_AGENTS).sort();
    for (const id of expectedIds) {
      if (!actualFiles.includes(id)) errors.push(`agents/${id}.md: missing`);
    }
    for (const id of actualFiles) {
      if (!expectedIds.includes(id)) {
        errors.push(`agents/${id}.md: unexpected agent not registered in contract check`);
      }
    }

    for (const [id, requiredHeadings] of Object.entries(EXPECTED_AGENTS)) {
      const filePath = path.join(agentsDir, `${id}.md`);
      if (!fs.existsSync(filePath)) continue;

      const raw = fs.readFileSync(filePath, 'utf8');
      checkTextHygiene(errors, `agents/${id}.md`, raw);

      let agent;
      try {
        agent = parseAgentMarkdown(raw, id);
      } catch (err) {
        errors.push(`agents/${id}.md: ${err.message}`);
        continue;
      }

      if (agent.mode !== 'subagent') {
        errors.push(`agents/${id}.md: expected mode "subagent", got "${agent.mode}"`);
      }
      if (!Array.isArray(agent.permissions) || agent.permissions.length === 0) {
        errors.push(`agents/${id}.md: missing non-empty permissions array`);
      } else {
        for (const [i, perm] of agent.permissions.entries()) {
          if (!perm.action || !perm.resource || !['allow', 'deny', 'ask'].includes(perm.effect)) {
            errors.push(`agents/${id}.md: invalid permission entry at index ${i}`);
          }
        }
      }

      for (const heading of requiredHeadings) {
        if (!agent.prompt.includes(heading)) {
          errors.push(`agents/${id}.md: missing required section "${heading}"`);
        }
      }

      for (const token of AGENT_ISOLATION_TOKENS[id] ?? []) {
        if (!agent.prompt.includes(token)) {
          errors.push(`agents/${id}.md: missing required isolation token "${token}"`);
        }
      }

      if (id === 'spec-reviewer') {
        for (const token of AGENT_SPEC_REVIEW_TOKENS) {
          if (!agent.prompt.includes(token)) {
            errors.push(`agents/${id}.md: missing required spec-review token "${token}"`);
          }
        }
      }
    }
  }

  // 2. Workflow rules hygiene & cross-references
  if (!fs.existsSync(workflowPath)) {
    errors.push('rules/workflow.md: missing');
  } else {
    const workflow = fs.readFileSync(workflowPath, 'utf8');
    checkTextHygiene(errors, 'rules/workflow.md', workflow);

    for (const id of Object.keys(EXPECTED_AGENTS)) {
      if (!workflow.includes(id)) {
        errors.push(`rules/workflow.md: does not reference agent "${id}"`);
      }
    }
    for (const token of WORKFLOW_CONTRACT_TOKENS) {
      if (!workflow.includes(token)) {
        errors.push(`rules/workflow.md: missing required contract token "${token}"`);
      }
    }
    for (const token of WORKFLOW_COMPACTION_TOKENS) {
      if (!workflow.includes(token)) {
        errors.push(`rules/workflow.md: missing required compaction token "${token}"`);
      }
    }
    for (const token of WORKFLOW_ISOLATION_TOKENS) {
      if (!workflow.includes(token)) {
        errors.push(`rules/workflow.md: missing required isolation token "${token}"`);
      }
    }
    for (const token of WORKFLOW_SPEC_REVIEW_TOKENS) {
      if (!workflow.includes(token)) {
        errors.push(`rules/workflow.md: missing required spec-review token "${token}"`);
      }
    }
  }

  // 3. Skills directory matches expected set and contracts
  const skillsDir = path.join(rootDir, 'skills');
  if (!fs.existsSync(skillsDir)) {
    errors.push('skills/: directory missing');
  } else {
    const actualSkillIds = fs
      .readdirSync(skillsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .filter((id) => {
        try {
          return fs.statSync(path.join(skillsDir, id, 'SKILL.md')).isFile();
        } catch {
          return false;
        }
      })
      .sort();

    const expectedIds = [...EXPECTED_SKILLS].sort();
    for (const id of expectedIds) {
      if (!actualSkillIds.includes(id)) {
        errors.push(`skills/${id}/SKILL.md: missing`);
      }
    }
    for (const id of actualSkillIds) {
      if (!expectedIds.includes(id)) {
        errors.push(`skills/${id}/SKILL.md: unexpected skill not registered in contract check`);
      }
    }

    const hygieneChecked = new Set();
    for (const id of EXPECTED_SKILLS) {
      const contract = SKILL_CONTRACTS[id];
      const skillPath = path.join(skillsDir, id, 'SKILL.md');
      if (!fs.existsSync(skillPath)) continue;
      const relPath = `skills/${id}/SKILL.md`;
      const raw = fs.readFileSync(skillPath, 'utf8');
      checkTextHygiene(errors, relPath, raw);
      hygieneChecked.add(path.resolve(skillPath));

      try {
        parseSkillMarkdown(raw, id);
      } catch (err) {
        errors.push(`${relPath}: ${err.message}`);
      }

      for (const token of contract.requiredTokens) {
        if (!raw.includes(token)) {
          errors.push(`${relPath}: missing required token "${token}"`);
        }
      }

      for (const [relFile, phrases] of Object.entries(contract.forbiddenPhrases)) {
        const filePath = path.join(skillsDir, id, ...relFile.split('/'));
        if (!fs.existsSync(filePath)) continue;
        const content = normalizeWhitespace(
          fs.readFileSync(filePath, 'utf8'),
        ).toLowerCase();
        for (const phrase of phrases) {
          if (content.includes(normalizeWhitespace(phrase).toLowerCase())) {
            errors.push(`skills/${id}/${relFile}: forbidden phrase "${phrase}"`);
          }
        }
      }

      for (const ref of contract.referenceFiles) {
        const refPath = path.join(skillsDir, id, ...ref.split('/'));
        let stat = null;
        try {
          stat = fs.statSync(refPath);
        } catch {
          stat = null;
        }
        if (!stat || !stat.isFile()) {
          errors.push(`skills/${id}/${ref}: missing`);
          continue;
        }
        const refRaw = fs.readFileSync(refPath, 'utf8');
        for (const token of contract.referenceRequiredTokens[ref] ?? []) {
          if (!refRaw.includes(token)) {
            errors.push(`skills/${id}/${ref}: missing required token "${token}"`);
          }
        }
      }
    }

    const skillFiles = listFilesRecursive(skillsDir).sort((left, right) =>
      path
        .relative(rootDir, left)
        .split(path.sep)
        .join('/')
        .localeCompare(path.relative(rootDir, right).split(path.sep).join('/')),
    );
    for (const filePath of skillFiles) {
      const relPath = path.relative(rootDir, filePath).split(path.sep).join('/');
      const isMarkdown = filePath.toLowerCase().endsWith('.md');
      const relFromSkills = path
        .relative(skillsDir, filePath)
        .split(path.sep)
        .join('/');
      const inReferences = relFromSkills.split('/').slice(0, -1).includes('references');
      if (!isMarkdown && !inReferences) continue;
      const raw = fs.readFileSync(filePath, 'utf8');
      if (isMarkdown && !hygieneChecked.has(path.resolve(filePath))) {
        checkTextHygiene(errors, relPath, raw);
      }
      if (inReferences && raw.includes('{{SOWA_CLI}}')) {
        errors.push(`${relPath}: forbidden {{SOWA_CLI}} placeholder in references`);
      }
    }
  }

  return errors;
}

export function main({ root = ROOT, stdout = process.stdout, stderr = process.stderr } = {}) {
  const errors = checkContracts({ root });
  if (errors.length > 0) {
    stderr.write(`sowa check-contracts: ${errors.length} error(s)\n`);
    for (const err of errors) stderr.write(`  - ${err}\n`);
    return 1;
  }
  const skillCount = EXPECTED_SKILLS.length;
  const skillLabel = `${skillCount} ${skillCount === 1 ? 'skill' : 'skills'}`;
  stdout.write(
    `sowa check-contracts: ok (${Object.keys(EXPECTED_AGENTS).length} agents, ${skillLabel}, workflow.md)\n`,
  );
  return 0;
}

const resolveRealPath = (value) => {
  try {
    return fs.realpathSync(value);
  } catch {
    return path.resolve(value);
  }
};

const isEntryPoint = () => {
  if (typeof process.argv[1] !== 'string' || process.argv[1].length === 0) return false;
  const moduleUrl = pathToFileURL(resolveRealPath(fileURLToPath(import.meta.url))).href;
  const entryUrl = pathToFileURL(resolveRealPath(process.argv[1])).href;
  return process.platform === 'win32'
    ? moduleUrl.toLowerCase() === entryUrl.toLowerCase()
    : moduleUrl === entryUrl;
};

if (isEntryPoint()) {
  process.exitCode = main();
}
