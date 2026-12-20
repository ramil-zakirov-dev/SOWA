#!/usr/bin/env node
/**
 * Contract guard for SOWA agent definitions and workflow rules.
 * Checks frontmatter integrity, required report sections, and guards against
 * hardcoded model names, personal paths, or stale per-slice AGENTS.md rules.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseAgentMarkdown } from '../index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const AGENTS_DIR = path.join(ROOT, 'agents');
const WORKFLOW_PATH = path.join(ROOT, 'rules', 'workflow.md');

const EXPECTED_AGENTS = {
  'stage-framer': ['## Verdict', '## Codebase seams', '## Blocking decisions', '## Proposed framing', '## Evidence'],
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

const errors = [];

const checkTextHygiene = (relPath, text) => {
  for (const rule of FORBIDDEN_PATTERNS) {
    if (rule.regex.test(text)) {
      errors.push(`${relPath}: forbidden ${rule.name}`);
    }
  }
};

// 1. Agents directory matches expected set and contracts
if (!fs.existsSync(AGENTS_DIR)) {
  errors.push('agents/: directory missing');
} else {
  const actualFiles = fs
    .readdirSync(AGENTS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => entry.name.slice(0, -3))
    .sort();

  const expectedIds = Object.keys(EXPECTED_AGENTS).sort();
  for (const id of expectedIds) {
    if (!actualFiles.includes(id)) errors.push(`agents/${id}.md: missing`);
  }
  for (const id of actualFiles) {
    if (!expectedIds.includes(id)) errors.push(`agents/${id}.md: unexpected agent not registered in contract check`);
  }

  for (const [id, requiredHeadings] of Object.entries(EXPECTED_AGENTS)) {
    const filePath = path.join(AGENTS_DIR, `${id}.md`);
    if (!fs.existsSync(filePath)) continue;

    const raw = fs.readFileSync(filePath, 'utf8');
    checkTextHygiene(`agents/${id}.md`, raw);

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
  }
}

// 2. Workflow rules hygiene & cross-references
if (!fs.existsSync(WORKFLOW_PATH)) {
  errors.push('rules/workflow.md: missing');
} else {
  const workflow = fs.readFileSync(WORKFLOW_PATH, 'utf8');
  checkTextHygiene('rules/workflow.md', workflow);

  for (const id of Object.keys(EXPECTED_AGENTS)) {
    if (!workflow.includes(id)) {
      errors.push(`rules/workflow.md: does not reference agent "${id}"`);
    }
  }
  for (const token of ['## Verification Plan', 'in-place', 'no changes', 'initial section']) {
    if (!workflow.includes(token)) {
      errors.push(`rules/workflow.md: missing required contract token "${token}"`);
    }
  }
}

if (errors.length > 0) {
  console.error(`sowa check-contracts: ${errors.length} error(s)`);
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}

console.log(`sowa check-contracts: ok (${Object.keys(EXPECTED_AGENTS).length} agents, workflow.md)`);
