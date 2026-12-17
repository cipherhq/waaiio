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

/**
 * Split a shell command line into simple commands on unquoted ;, &, |, and newlines.
 * Quoted text (a commit message) stays inside its command, and the body of a heredoc
 * is dropped (it is data, not commands), so words in a message are never read as commands.
 */
function simpleCommands(line) {
  const out = [];
  let cur = '';
  let quote = null;
  let heredoc = null;
  const lines = line.split('\n');
  for (let li = 0; li < lines.length; li++) {
    const text = lines[li];
    if (heredoc && !quote) {
      if (text.replace(/^\t+/, '') === heredoc) heredoc = null;
      continue;
    }
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (quote) {
        if (ch === '\\' && quote === '"') { cur += ch + (text[i + 1] ?? ''); i++; continue; }
        if (ch === quote) quote = null;
        cur += ch;
        continue;
      }
      if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
      if (ch === '<' && text[i + 1] === '<' && text[i + 2] !== '<') {
        const m = /^<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(text.slice(i));
        if (m) { heredoc = m[2]; cur += m[0]; i += m[0].length - 1; continue; }
      }
      if (ch === ';' || ch === '&' || ch === '|') { out.push(cur); cur = ''; continue; }
      cur += ch;
    }
    if (quote) cur += '\n';
    else { out.push(cur); cur = ''; }
  }
  out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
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

// Same rule as scripts/agent-guard-rails.mjs: a line that starts with the trailer (not a mention inside a subject).
const ATTRIBUTION = /(?:^[ \t>"']*|-m[ \t]*["']|--trailer[ =]["']?)(co-authored-by:.*(claude|codex|anthropic|openai|chatgpt|\bgpt|copilot|gemini|cursor|(?<![@.\w])ai(?![.\w@-])|noreply@anthropic\.com)|(🤖[ \t]*)?generated (with|by) \[?(claude|codex|chatgpt|openai|anthropic))/im;

const reasons = [];
for (const cmd of simpleCommands(command)) {
  const g = gitInvocation(words(cmd));
  if (!g) continue;
  const { sub, args } = g;

  const shortFlags = (letter) => args.some((a) => /^-[a-zA-Z]+$/.test(a) && a.slice(1).includes(letter));
  if (args.includes('--no-verify') || (sub === 'commit' && shortFlags('n'))) {
    reasons.push('`--no-verify` skips the shared git hooks. Fix what the hook refuses instead.');
  }

  if (sub === 'add') {
    if (args.some((a) => ['-A', '--all', '.', './', ':/', ':/.', '-u', '--update', '*'].includes(a)) || shortFlags('A') || shortFlags('u')) {
      reasons.push('Stage files by name. `git add -A`, `git add .` and `git add -u` can sweep machine-only files into a commit.');
    }
    const bad = args.filter((a) => !a.startsWith('-') && isMachineOnlyPath(a));
    if (bad.length) reasons.push(`Machine-only paths must never be committed: ${bad.join(', ')}`);
  }

  if (sub === 'commit') {
    if (args.includes('--all') || shortFlags('a')) {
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
    // Skip options, and the value of the options that take one (-b/-B <branch>, --reason <text>).
    let path;
    for (let k = 1; k < args.length; k++) {
      if (['-b', '-B', '--reason'].includes(args[k])) { k++; continue; }
      if (args[k].startsWith('-')) continue;
      path = args[k];
      break;
    }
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
