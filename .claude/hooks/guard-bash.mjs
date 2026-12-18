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

/** Split words without interpreting expansions; quoted fragments stay in their word. */
function words(cmd) {
  const out = [];
  let word = '';
  let started = false;
  let quote = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === '\\' && quote === '"' && i + 1 < cmd.length) word += cmd[++i];
      else word += ch;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; started = true; continue; }
    if (ch === '\\' && i + 1 < cmd.length) { word += cmd[++i]; started = true; continue; }
    if (/\s/.test(ch)) {
      if (started) out.push(word);
      word = '';
      started = false;
      continue;
    }
    word += ch;
    started = true;
  }
  if (started) out.push(word);
  return out;
}

const nameOf = word => word?.split('/').at(-1);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const CONTROL_PREFIXES = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', '{', '(']);
const WRAPPER_OPTIONS_WITH_VALUE = {
  command: [],
  builtin: [],
  env: ['-u', '--unset', '-C', '--chdir', '-S', '--split-string'],
  exec: ['-a'],
  sudo: ['-u', '--user', '-g', '--group', '-h', '--host', '-p', '--prompt', '-C', '-R', '-T'],
  time: ['-f', '--format', '-o', '--output'],
  timeout: ['-k', '--kill-after', '-s', '--signal'],
  nice: ['-n', '--adjustment'],
  nohup: [],
  xargs: ['-I', '-i', '-n', '-P', '-L', '-l', '-d', '-E', '-e', '-s', '--max-args', '--max-procs'],
};

/** Locate the executable word, skipping assignments and recognized command wrappers. */
function commandPosition(w) {
  let i = 0;
  while (i < w.length) {
    const word = w[i];
    if (ASSIGNMENT.test(word) || CONTROL_PREFIXES.has(word)) { i++; continue; }
    // Leading shell redirections may have an attached or separate target.
    const redirection = /^(?:[0-9]+)?(?:<<<|<<-?|>>|<>|>\||>&|<&|>|<)(.*)$/.exec(word);
    if (redirection) { i += redirection[1] ? 1 : 2; continue; }

    const wrapper = nameOf(word);
    if (!Object.hasOwn(WRAPPER_OPTIONS_WITH_VALUE, wrapper)) return i;
    const valueOptions = WRAPPER_OPTIONS_WITH_VALUE[wrapper];
    i++;
    while (i < w.length && w[i].startsWith('-')) {
      if (w[i] === '--') { i++; break; }
      i += valueOptions.includes(w[i]) ? 2 : 1;
    }
    // timeout takes a duration before the wrapped executable.
    if (wrapper === 'timeout') i++;
  }
  return i;
}

/** A recognized shell reading its program from stdin, not running a script or -c string. */
function shellReadsStdin(command) {
  const w = words(command);
  const i = commandPosition(w);
  if (!['bash', 'sh', 'dash', 'zsh', 'ksh'].includes(nameOf(w[i]))) return false;
  const args = w.slice(i + 1);
  const stop = args.findIndex(a => a === '--' || !a.startsWith('-'));
  const options = stop < 0 ? args : args.slice(0, stop);
  const shortOption = (a, flag) => /^-[A-Za-z]+$/.test(a) && a.slice(1).includes(flag);
  if (options.some(a => shortOption(a, 'c'))) return false;
  if (options.some(a => shortOption(a, 's'))) return true;
  return stop < 0 || (args[stop] === '--' && stop === args.length - 1);
}

/** Check the two bounded stdin forms: a shell's own heredoc and a cat-to-shell pipe. */
function executableHeredoc(segments, heredoc) {
  const source = segments[heredoc.segment];
  if (!source || !heredoc.stdin) return false;
  const command = source.command.slice(0, heredoc.offset) +
    source.command.slice(heredoc.offset + heredoc.marker.length);
  if (shellReadsStdin(command)) return true;

  const w = words(command);
  const i = commandPosition(w);
  if (nameOf(w[i]) !== 'cat' || !w.slice(i + 1).every(a => a.startsWith('-'))) return false;
  const downstream = segments[heredoc.segment + 1];
  return (source.separator === '|' || source.separator === '|&') &&
    Boolean(downstream && shellReadsStdin(downstream.command));
}

/**
 * Split simple commands on unquoted shell separators. A literal heredoc is data;
 * a recognized executable stdin heredoc is checked with the same parser.
 * This is a bounded early-warning parser, never an interpreter.
 */
function simpleCommands(line) {
  const out = [];
  let cur = '';
  let quote = null;
  let heredoc = null;
  const lines = line.split('\n');
  for (const text of lines) {
    if (heredoc && !quote) {
      const data = heredoc.stripTabs ? text.replace(/^\t+/, '') : text;
      if (data === heredoc.delimiter) {
        if (heredoc.executable) out.push(...simpleCommands(heredoc.body.join('\n')));
        heredoc = null;
      } else if (heredoc.executable) {
        heredoc.body.push(data);
      }
      continue;
    }

    const segments = [];
    const push = separator => {
      if (cur.trim()) { segments.push({ command: cur, separator }); out.push(cur); }
      cur = '';
    };
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (quote) {
        if (ch === '\\' && quote === '"') { cur += ch + (text[i + 1] ?? ''); i++; continue; }
        if (ch === quote) quote = null;
        cur += ch;
        continue;
      }
      if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
      if (ch === '\\' && i + 1 < text.length) { cur += ch + text[++i]; continue; }
      if (ch === '<' && text[i + 1] === '<' && text[i + 2] !== '<' && text[i - 1] !== '<') {
        const m = /^<<(-?)\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/.exec(text.slice(i));
        if (m && !heredoc) {
          const descriptor = /(?:^|\s)([0-9]+)$/.exec(cur)?.[1];
          const prefix = descriptor ?? '';
          heredoc = { delimiter: m[3], stripTabs: m[1] === '-', marker: prefix + m[0],
            segment: segments.length, offset: cur.length - prefix.length,
            stdin: !descriptor || descriptor === '0', body: [], executable: false };
          cur += m[0];
          i += m[0].length - 1;
          continue;
        }
      }
      // A descriptor duplicate or clobber redirection is not a command separator.
      if ((ch === '&' || ch === '|') && (cur.endsWith('>') || cur.endsWith('<'))) {
        cur += ch;
        continue;
      }
      if (ch === ';' || ch === '&' || ch === '|') {
        const next = text[i + 1];
        const pair = (ch === '&' && next === '&') || (ch === '|' && (next === '|' || next === '&'));
        push(pair ? ch + next : ch);
        if (pair) i++;
        continue;
      }
      cur += ch;
    }
    if (quote) cur += '\n';
    else {
      push(null);
      if (heredoc) heredoc.executable = executableHeredoc(segments, heredoc);
    }
  }
  if (heredoc?.executable) out.push(...simpleCommands(heredoc.body.join('\n')));
  out.push(cur);
  return out.map(x => x.trim()).filter(Boolean);
}

/** The git subcommand and its arguments, skipping options such as -C <dir> and -c k=v. */
function gitInvocation(w) {
  const i = commandPosition(w);
  if (nameOf(w[i]) !== 'git') return null;
  let j = i + 1;
  while (j < w.length && w[j].startsWith('-')) {
    if (['-C', '-c', '--git-dir', '--work-tree'].includes(w[j])) j += 2;
    else j++;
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
