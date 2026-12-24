#!/usr/bin/env node
/**
 * Guard rails that stop every coding agent (Claude, Codex) and every person the same way.
 * Owner-approved 2026-12-17 (shared agent rulebook, AGENTS.md "Guard rails").
 *
 * Used by the git hooks in .husky/ and by the CI "Engineering governance" job, so the
 * local check and the CI backstop share one list of rules.
 *
 *   node scripts/agent-guard-rails.mjs commit-msg <message-file>
 *   node scripts/agent-guard-rails.mjs staged            (paths on stdin, one per line)
 *   node scripts/agent-guard-rails.mjs pre-push <remote-name> (git's pre-push lines on stdin)
 *   node scripts/agent-guard-rails.mjs rulebook          (AGENTS.md size, CLAUDE.md import, ci.yml size)
 *   node scripts/agent-guard-rails.mjs range <base> <head>  (every commit in base..head)
 *
 * Exit 0 = allowed, 1 = refused (each reason printed), 2 = the check could not run.
 */

import { readFileSync, existsSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// ── Rules ──────────────────────────────────────────────────────────────────

/**
 * AI attribution lines (Owner rule 2026-12-16: no AI attribution in the public repo).
 * A Co-Authored-By trailer naming an AI tool or an AI vendor address, or a
 * "Generated with Claude Code / Codex" line. Plain mentions such as "update CLAUDE.md" pass.
 */
const ATTRIBUTION_PATTERNS = [
  /^[ \t>]*co-authored-by:.*(claude|codex|anthropic|openai|chatgpt|\bgpt|copilot|gemini|cursor|(?<![@.\w])ai(?![.\w@-])|noreply@anthropic\.com)/im,
  /^[ \t>]*(🤖[ \t]*)?generated (with|by) \[?(claude|codex|chatgpt|openai|anthropic)/im,
];

/**
 * Paths that only make sense on one machine and must never be committed
 * (the #1306 accident swept local `.agents/skills/source-command-*` copies into a public PR).
 * Prefixes end with `/`; other entries match the exact path.
 */
const MACHINE_ONLY_PREFIXES = [
  '.serena/',
  'artifacts/',
  '.claude/worktrees/',
  'scripts/__tests__/.reduced-integration/',
  '.playwright-mcp/',
  '.codex/',
  '.husky/_/',
  'graphify-out/',
  '.agents/skills/source-command-',
];
const MACHINE_ONLY_EXACT = ['.claude/settings.local.json', '.mcp.json'];

/** Owner 2026-12-17: Codex is set to read 65,536 bytes (project_doc_max_bytes); keep headroom. */
const AGENTS_MD_MAX_BYTES = 60000;

/**
 * GitHub refuses a workflow file over 512,000 bytes and then runs NO job at all: the run is
 * marked failed with zero jobs, so it reads as a mysterious whole-run failure rather than a size
 * error. ci.yml reached 511,878 bytes with 122 bytes to spare before PR #1545 moved 21 inline
 * step bodies into scripts/ and brought it back to 432,912.
 *
 * Refuse at 500,000 rather than at the cap, so there is still ~12 KB of room to move another
 * body out instead of a branch whose CI cannot start. Sizes are measured in BYTES
 * (statSync().size): ci.yml holds multi-byte UTF-8, so a character count reads ~1.4 KB small
 * and would make this guard quietly too generous.
 */
const CI_WORKFLOW = '.github/workflows/ci.yml';
const CI_WORKFLOW_MAX_BYTES = 500000;
const GITHUB_WORKFLOW_CAP_BYTES = 512000;

/**
 * Attribution lines in commits made before the rule was enforced stay in history
 * (rewriting a pushed branch would need a force-push, which is forbidden). The range
 * check refuses attribution only in commits committed at or after this time.
 */
const ATTRIBUTION_ENFORCED_FROM = Date.parse('2026-12-17T00:00:00Z');

// ── Helpers ────────────────────────────────────────────────────────────────

function attributionLines(message) {
  const found = [];
  for (const line of message.split('\n')) {
    if (ATTRIBUTION_PATTERNS.some((re) => re.test(line))) found.push(line.trim());
  }
  return found;
}

export function isMachineOnlyPath(path) {
  const p = path.replace(/^\.\//, '');
  return MACHINE_ONLY_EXACT.includes(p) || MACHINE_ONLY_PREFIXES.some((prefix) => p.startsWith(prefix));
}

function git(args, opts = {}) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts });
}

function readStdin() {
  try {
    return readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function refuse(title, lines, hint) {
  console.error('');
  console.error(`REFUSED: ${title}`);
  for (const l of lines) console.error(`  - ${l}`);
  if (hint) console.error(hint);
  console.error('');
}

// ── Checks ─────────────────────────────────────────────────────────────────

function checkCommitMsg(file) {
  // Comment lines are removed by git before the commit is stored.
  const message = readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => !l.startsWith('#'))
    .join('\n');
  const found = attributionLines(message);
  if (found.length) {
    refuse('the commit message has AI attribution lines (Owner rule 2026-12-16).', found,
      'Remove those lines and commit again.');
    return 1;
  }
  return 0;
}

function checkStaged() {
  const paths = readStdin().split('\n').filter((l) => l.trim());
  const bad = paths.filter(isMachineOnlyPath);
  if (bad.length) {
    refuse('machine-only paths are staged. They must never be committed.', bad,
      'Unstage them with: git restore --staged <path>   (stage files by name, never git add -A)');
    return 1;
  }
  return 0;
}

const ZERO = /^0+$/;

function checkPrePush(remoteName) {
  const lines = readStdin().split('\n').map((l) => l.trim()).filter(Boolean);
  const problems = [];
  for (const line of lines) {
    const [localRef, localSha, remoteRef, remoteSha] = line.split(/\s+/);
    if (!remoteRef) continue;
    if (remoteRef === 'refs/heads/main') {
      problems.push(`push to main (${localRef} -> ${remoteRef}). main changes only through a reviewed pull request.`);
      continue;
    }
    // Deleting a remote branch (local sha all zeros) is not a force-push.
    if (ZERO.test(localSha) || ZERO.test(remoteSha)) continue;
    let fastForward = false;
    try {
      git(['merge-base', '--is-ancestor', remoteSha, localSha], { stdio: 'ignore' });
      fastForward = true;
    } catch {
      fastForward = false;
    }
    if (!fastForward) {
      problems.push(
        `force-push to ${remoteRef} on ${remoteName || 'the remote'}: ${remoteSha.slice(0, 12)} is not part of ${localSha.slice(0, 12)}. ` +
          'Merge the remote branch (git fetch, then git merge), never rebase or force-push an open PR. ' +
          'If the remote commit is unknown here, run git fetch first.',
      );
    }
  }
  if (problems.length) {
    refuse('this push is not allowed.', problems);
    return 1;
  }
  return 0;
}

function checkRulebook() {
  const problems = [];
  if (!existsSync('AGENTS.md')) {
    problems.push('AGENTS.md is missing.');
  } else {
    const size = statSync('AGENTS.md').size;
    if (size > AGENTS_MD_MAX_BYTES) {
      problems.push(`AGENTS.md is ${size} bytes; the limit is ${AGENTS_MD_MAX_BYTES} so Codex never cuts it off. Move reference material to docs/agents/REFERENCE.md.`);
    } else {
      console.log(`PASS: AGENTS.md is ${size} bytes (limit ${AGENTS_MD_MAX_BYTES}).`);
    }
  }
  if (!existsSync('CLAUDE.md')) {
    problems.push('CLAUDE.md is missing.');
  } else {
    const imports = readFileSync('CLAUDE.md', 'utf8').split('\n').some((l) => l.trim() === '@AGENTS.md');
    if (!imports) problems.push('CLAUDE.md does not import the shared rulebook (a line that is exactly "@AGENTS.md").');
    else console.log('PASS: CLAUDE.md imports @AGENTS.md.');
  }
  if (!existsSync(CI_WORKFLOW)) {
    problems.push(`${CI_WORKFLOW} is missing.`);
  } else {
    const size = statSync(CI_WORKFLOW).size;
    if (size > CI_WORKFLOW_MAX_BYTES) {
      problems.push(
        `${CI_WORKFLOW} is ${size} bytes; the limit is ${CI_WORKFLOW_MAX_BYTES} and GitHub's hard cap is ` +
          `${GITHUB_WORKFLOW_CAP_BYTES}, above which GitHub runs no job at all and reports a bare failure ` +
          'with zero jobs. Move a large inline "run:" body into scripts/ and call it with ' +
          '"run: bash scripts/<name>.sh" (see scripts/ci-waaiio-delivery-603.sh), keeping the body verbatim ' +
          'and the step\'s own env:.',
      );
    } else {
      console.log(`PASS: ${CI_WORKFLOW} is ${size} bytes (limit ${CI_WORKFLOW_MAX_BYTES}, GitHub cap ${GITHUB_WORKFLOW_CAP_BYTES}).`);
    }
  }
  if (problems.length) {
    refuse('the shared rulebook check failed.', problems);
    return 1;
  }
  return 0;
}

function checkRange(base, head) {
  if (!base || !head) {
    console.error('usage: agent-guard-rails.mjs range <base> <head>');
    return 2;
  }
  const out = git(['log', '--format=%H%x00%ct%x00%B%x1e', `${base}..${head}`]);
  const commits = out.split('\x1e').map((c) => c.replace(/^\n/, '')).filter((c) => c.trim());
  const problems = [];
  const warnings = [];
  for (const entry of commits) {
    const [sha, ct, body] = entry.split('\x00');
    const found = attributionLines(body || '');
    if (found.length) {
      const msg = `${sha} has AI attribution: ${found.join(' | ')}`;
      if (Number(ct) * 1000 >= ATTRIBUTION_ENFORCED_FROM) problems.push(msg);
      else warnings.push(`${msg} (committed before 2026-12-17, not refused)`);
    }
    // A merge commit is compared with its first parent, so files it brings in count as added.
    const parents = git(['rev-list', '--parents', '-n', '1', sha]).trim().split(/\s+/).slice(1);
    // -z: names are not quoted, so a non-ASCII name is compared as it is.
    const addedArgs = parents.length > 1
      ? ['diff', '-z', '--no-renames', '--name-only', '--diff-filter=A', parents[0], sha]
      : ['diff-tree', '-z', '--root', '--no-commit-id', '--no-renames', '-r', '--name-only', '--diff-filter=A', sha];
    const added = git(addedArgs).split('\0').filter(Boolean);
    const bad = [...new Set(added.filter(isMachineOnlyPath))];
    if (bad.length) problems.push(`${sha} adds machine-only paths: ${bad.join(', ')}`);
  }
  for (const w of warnings) console.warn(`WARN: ${w}`);
  if (problems.length) {
    refuse(`${problems.length} problem(s) in commits ${base.slice(0, 12)}..${head.slice(0, 12)}.`, problems);
    return 1;
  }
  console.log(`PASS: ${commits.length} commit(s) in ${base.slice(0, 12)}..${head.slice(0, 12)} have no AI attribution and add no machine-only paths.`);
  return 0;
}

// ── Main ───────────────────────────────────────────────────────────────────

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const [cmd, a, b] = process.argv.slice(2);
  let code = 2;
  try {
    switch (cmd) {
      case 'commit-msg': code = checkCommitMsg(a); break;
      case 'staged': code = checkStaged(); break;
      case 'pre-push': code = checkPrePush(a); break;
      case 'rulebook': code = checkRulebook(); break;
      case 'range': code = checkRange(a, b); break;
      default:
        console.error('usage: agent-guard-rails.mjs commit-msg|staged|pre-push|rulebook|range ...');
        code = 2;
    }
  } catch (e) {
    console.error(`ERROR: the guard-rail check could not run: ${e.message}`);
    code = 2;
  }
  process.exit(code);
}
