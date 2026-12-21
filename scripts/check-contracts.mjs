#!/usr/bin/env node
/**
 * Contract guard for SOWA agent definitions and workflow rules.
 * Checks frontmatter integrity, required report sections, isolation and
 * compaction contract tokens, and guards against hardcoded model names,
 * personal paths, or stale per-slice AGENTS.md rules.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseAgentMarkdown } from '../index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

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

const checkTextHygiene = (errors, relPath, text) => {
  for (const rule of FORBIDDEN_PATTERNS) {
    if (rule.regex.test(text)) {
      errors.push(`${relPath}: forbidden ${rule.name}`);
    }
  }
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
  stdout.write(
    `sowa check-contracts: ok (${Object.keys(EXPECTED_AGENTS).length} agents, workflow.md)\n`,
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
