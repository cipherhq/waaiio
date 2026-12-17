#!/usr/bin/env node
/**
 * Claude Code PreToolUse hook for Bash (wired in .claude/settings.json).
 * Blocks, before they run, the same things the git hooks and CI refuse
 * (scripts/agent-guard-rails.mjs). It is an early warning only: the git hooks
 * and the CI "Engineering governance" job are the guard rails both tools share.
 *
 * Input: the hook JSON on stdin ({ tool_name, tool_input: { command } }).
 * Exit 2 with a reason on stderr blocks the command; exit 0 allows it.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
let isMachineOnlyPath = () => false;
try {
  ({ isMachineOnlyPath } = await import(pathToFileURL(join(here, '..', '..', 'scripts', 'agent-guard-rails.mjs')).href));
} catch {
  // Without the shared list the git hooks and CI still refuse machine-only paths.
}

let command = '';
try {
  const input = JSON.parse(readFileSync(0, 'utf8') || '{}');
  command = String(input?.tool_input?.command ?? '');
} catch {
  process.exit(0);
}

/** Split a shell command line into simple commands (on ;, &&, ||, |, newlines). */
function simpleCommands(line) {
  return line.split(/(?:&&|\|\||;|\||\n)/).map((s) => s.trim()).filter(Boolean);
}

/** Rough shell word split that respects single and double quotes. */
function words(cmd) {
  const out = [];
  const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(cmd))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

/** The git subcommand and its arguments, skipping options such as -C <dir> and -c k=v. */
function gitInvocation(w) {
  const i = w.findIndex((x) => x === 'git' || x.endsWith('/git'));
  if (i < 0) return null;
  let j = i + 1;
  while (j < w.length && w[j].startsWith('-')) {
    if (['-C', '-c', '--git-dir', '--work-tree'].includes(w[j])) j += 2;
    else j += 1;
  }
  return { sub: w[j], args: w.slice(j + 1) };
}

const ATTRIBUTION = /co-authored-by:[^\n]*(claude|codex|anthropic|openai|chatgpt|\bgpt|copilot|gemini|cursor|\bai\b)|generated (with|by) \[?(claude|codex|chatgpt|openai|anthropic)/i;

const reasons = [];
for (const cmd of simpleCommands(command)) {
  const g = gitInvocation(words(cmd));
  if (!g) continue;
  const { sub, args } = g;

  if (args.includes('--no-verify') || (sub === 'commit' && args.includes('-n'))) {
    reasons.push('`--no-verify` skips the shared git hooks. Fix what the hook refuses instead.');
  }

  if (sub === 'add') {
    if (args.some((a) => ['-A', '--all', '.', ':/', '-u', '--update'].includes(a))) {
      reasons.push('Stage files by name. `git add -A`, `git add .` and `git add -u` can sweep machine-only files into a commit.');
    }
    const bad = args.filter((a) => !a.startsWith('-') && isMachineOnlyPath(a));
    if (bad.length) reasons.push(`Machine-only paths must never be committed: ${bad.join(', ')}`);
  }

  if (sub === 'commit') {
    if (args.some((a) => a === '-a' || a === '--all' || /^-[a-zA-Z]*a[a-zA-Z]*$/.test(a) && !a.startsWith('--'))) {
      reasons.push('`git commit -a` stages every changed file. Stage files by name.');
    }
    if (ATTRIBUTION.test(command)) reasons.push('No AI attribution lines in commit messages (Owner rule 2026-12-16).');
  }

  if (sub === 'push') {
    if (args.some((a) => ['-f', '--force', '--force-if-includes'].includes(a) || a.startsWith('--force-with-lease') || /^-[a-zA-Z]*f/.test(a) && !a.startsWith('--'))) {
      reasons.push('Never force-push. Merge the remote branch instead (never rebase an open PR).');
    }
    const refspecs = args.filter((a) => !a.startsWith('-')).slice(1);
    if (refspecs.some((r) => r.startsWith('+'))) reasons.push('A `+refspec` is a force-push. Never force-push.');
    if (refspecs.some((r) => /(^|:)(refs\/heads\/)?main$/.test(r.replace(/^\+/, '')))) {
      reasons.push('Never push to main. main changes only through a reviewed pull request.');
    }
  }

  if (sub === 'worktree' && args[0] === 'add') {
    const path = args.slice(1).find((a) => !a.startsWith('-'));
    if (path && /^\/(private\/)?tmp(\/|$)/.test(path)) {
      reasons.push('Never create worktrees in /tmp or /private/tmp. Use .claude/worktrees.');
    }
  }
}

if (reasons.length) {
  console.error(`Blocked by the Waaiio guard rails (.claude/hooks/guard-bash.mjs):\n- ${[...new Set(reasons)].join('\n- ')}`);
  process.exit(2);
}
process.exit(0);
