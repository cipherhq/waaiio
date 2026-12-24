import { execFileSync, spawnSync } from 'child_process';
import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * The shared guard rails (Owner 2026-12-17): scripts/agent-guard-rails.mjs, used by the
 * .husky hooks and the CI governance job, and the Claude-only early warning
 * .claude/hooks/guard-bash.mjs. Real git commands in a temporary repository.
 */

const SCRIPT = resolve('scripts/agent-guard-rails.mjs');
const CLAUDE_HOOK = resolve('.claude/hooks/guard-bash.mjs');
const ATTRIBUTION = ['Co-Authored-By', 'Claude Opus 5.5 <noreply@anthropic.com>'].join(': ');

const ENV: NodeJS.ProcessEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))),
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
};

let repo: string;
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env: ENV, encoding: 'utf-8', stdio: 'pipe' }).trim();
const run = (args: string[], input = '', cwd = repo) => {
  const r = spawnSync('node', [SCRIPT, ...args], { cwd, env: ENV, input, encoding: 'utf-8' });
  return { code: r.status, out: r.stdout + r.stderr };
};
function commit(message: string, files: Record<string, string>) {
  for (const [p, c] of Object.entries(files)) {
    execFileSync('mkdir', ['-p', join(repo, p, '..')]);
    writeFileSync(join(repo, p), c);
    git('add', '-f', '--', p);
  }
  git('commit', '-q', '--allow-empty', '-m', message);
  return git('rev-parse', 'HEAD');
}

beforeAll(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), 'guard-rails-')));
  git('init', '-q', '-b', 'main');
  commit('base', { 'a.txt': 'a\n' });
});
afterAll(() => rmSync(repo, { recursive: true, force: true }));

describe('commit-msg', () => {
  const check = (msg: string) => { const f = join(repo, 'MSG'); writeFileSync(f, msg); return run(['commit-msg', f]); };
  it.each([
    `feat: x\n\n${ATTRIBUTION}\n`,
    'feat: x\n\nCo-authored-by: Codex <codex@openai.com>\n',
    'feat: x\n\nCo-Authored-By: ChatGPT <bot@example.com>\n',
    `feat: x\n\n\u{1F916} Generated with [Claude Code](https://claude.com/claude-code)\n`,
  ])('refuses an attribution line (%#)', msg => {
    const r = check(msg);
    expect(r.code).toBe(1);
    expect(r.out).toContain('AI attribution');
  });
  it.each([
    'docs: update CLAUDE.md to import AGENTS.md\n',
    'feat: x\n\nCo-Authored-By: Jane Doe <jane@example.com>\n',
    'feat: x\n\nCo-Authored-By: Jane Doe <jane@ai.example>\n',
    `feat: x\n# ${ATTRIBUTION}\n`,
  ])('lets a normal message through (%#)', msg => expect(check(msg).code).toBe(0));
});

describe('staged', () => {
  it('refuses machine-only paths and lets shared files through', () => {
    const bad = run(['staged'], '.serena/p.yml\nsrc/a.ts\n.claude/settings.local.json\n.agents/skills/source-command-deploy/SKILL.md\n');
    expect(bad.code).toBe(1);
    expect(bad.out).toContain('.serena/p.yml');
    expect(bad.out).toContain('.claude/settings.local.json');
    expect(bad.out).toContain('source-command-deploy');
    expect(bad.out).not.toContain('src/a.ts');
    expect(run(['staged'], '.claude/settings.json\n.agents/skills/requirements/SKILL.md\nAGENTS.md\n').code).toBe(0);
  });
});

describe('pre-push', () => {
  const Z = '0'.repeat(40);
  it('refuses a push to main, a force-push, and lets a fast-forward or a branch delete through', () => {
    const a = git('rev-parse', 'HEAD');
    const b = commit('feat: b', { 'b.txt': 'b\n' });
    git('checkout', '-q', '-b', 'side', a);
    const c = commit('feat: c', { 'c.txt': 'c\n' });
    git('checkout', '-q', 'main');
    expect(run(['pre-push', 'origin'], `refs/heads/main ${b} refs/heads/main ${a}\n`).code).toBe(1);
    const force = run(['pre-push', 'origin'], `refs/heads/side ${c} refs/heads/feat ${b}\n`);
    expect(force.code).toBe(1);
    expect(force.out).toContain('force-push');
    expect(run(['pre-push', 'origin'], `refs/heads/main ${b} refs/heads/feat ${a}\n`).code).toBe(0);
    expect(run(['pre-push', 'origin'], `refs/heads/side ${c} refs/heads/new ${Z}\n`).code).toBe(0);
    expect(run(['pre-push', 'origin'], `(delete) ${Z} refs/heads/old ${a}\n`).code).toBe(0);
  });
});

describe('range (CI)', () => {
  it('refuses new attribution lines and machine-only paths, warns on old ones, passes a clean range', () => {
    git('checkout', '-q', '-b', 'range', 'main');
    const base = git('rev-parse', 'HEAD');
    commit('feat: clean', { 'd.txt': 'd\n' });
    const clean = git('rev-parse', 'HEAD');
    expect(run(['range', base, clean]).code).toBe(0);
    commit(`feat: e\n\n${ATTRIBUTION}`, { 'e.txt': 'e\n' });
    commit('chore: sneak', { 'artifacts/x.md': 'x\n' });
    const bad = run(['range', base, 'HEAD']);
    expect(bad.code).toBe(1);
    expect(bad.out).toContain('has AI attribution');
    expect(bad.out).toContain('adds machine-only paths: artifacts/x.md');
    // A commit made before the rule (2026-12-17) is only warned about.
    git('checkout', '-q', clean);
    execFileSync('git', ['commit', '-q', '--allow-empty', '-m', `old\n\n${ATTRIBUTION}`], { cwd: repo, env: { ...ENV, GIT_COMMITTER_DATE: '2026-12-10T00:00:00Z' } });
    const old = run(['range', base, 'HEAD']);
    expect(old.code).toBe(0);
    expect(old.out).toContain('not refused');
  });
});

describe('rulebook (CI)', () => {
  it('passes on this repository: AGENTS.md under 60,000 bytes and CLAUDE.md imports it', () => {
    const r = run(['rulebook'], '', process.cwd());
    expect(r.out).toContain('PASS: CLAUDE.md imports @AGENTS.md.');
    expect(r.code).toBe(0);
  });
  it('fails when AGENTS.md is too big or CLAUDE.md does not import it', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'rulebook-')));
    try {
      writeFileSync(join(dir, 'AGENTS.md'), 'x'.repeat(60001));
      writeFileSync(join(dir, 'CLAUDE.md'), '# T\n\nSee AGENTS.md\n');
      const r = run(['rulebook'], '', dir);
      expect(r.code).toBe(1);
      expect(r.out).toContain('60001 bytes');
      expect(r.out).toContain('does not import');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /**
   * The workflow-size guard (Owner-approved follow-up to PR #1545). GitHub refuses a workflow
   * file over 512,000 bytes and then runs no job at all, so the failure reads as a whole-run
   * failure with zero jobs rather than a size error. The guard refuses above 500,000 to leave
   * room to act.
   */
  describe('ci.yml size', () => {
    /** A fixture where only the workflow's size is in question. `bytes` is written as raw bytes. */
    const withWorkflow = (contents: string | Buffer) => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wf-size-')));
      writeFileSync(join(dir, 'AGENTS.md'), '# A\n');
      writeFileSync(join(dir, 'CLAUDE.md'), '# C\n\n@AGENTS.md\n');
      execFileSync('mkdir', ['-p', join(dir, '.github', 'workflows')]);
      writeFileSync(join(dir, '.github', 'workflows', 'ci.yml'), contents);
      return dir;
    };
    const atSize = (n: number) => {
      const dir = withWorkflow('x'.repeat(n));
      try { return run(['rulebook'], '', dir); } finally { rmSync(dir, { recursive: true, force: true }); }
    };

    it('passes on this repository and reports the size in bytes', () => {
      const r = run(['rulebook'], '', process.cwd());
      expect(r.code).toBe(0);
      expect(r.out).toMatch(/PASS: \.github\/workflows\/ci\.yml is \d+ bytes \(limit 500000, GitHub cap 512000\)/);
      const size = Number(/ci\.yml is (\d+) bytes/.exec(r.out)![1]);
      expect(size).toBe(statSync('.github/workflows/ci.yml').size);
      expect(size).toBeLessThanOrEqual(500000);
    });

    it('allows exactly the limit and refuses one byte more', () => {
      expect(atSize(500000).code).toBe(0);
      const over = atSize(500001);
      expect(over.code).toBe(1);
      expect(over.out).toContain('500001 bytes');
      expect(over.out).toContain('the limit is 500000');
      expect(over.out).toContain("512000");
    });

    it('names the hard cap and the way out, so whoever trips it does not have to work it out', () => {
      const r = atSize(500001);
      expect(r.out).toContain('runs no job at all');
      expect(r.out).toContain('zero jobs');
      expect(r.out).toContain('run: bash scripts/<name>.sh');
    });

    /**
     * The trap this guard exists to avoid: ci.yml holds multi-byte UTF-8 (em-dashes, emoji in
     * echo strings), so a character count reads smaller than the file is. 499,998 characters
     * here are 500,002 bytes and must be refused.
     */
    it('measures bytes, not characters', () => {
      const text = '\u2014'.repeat(2) + 'x'.repeat(499996);
      expect(text.length).toBe(499998);
      const buf = Buffer.from(text, 'utf8');
      expect(buf.byteLength).toBe(500002);
      const dir = withWorkflow(buf);
      try {
        const r = run(['rulebook'], '', dir);
        expect(r.code).toBe(1);
        expect(r.out).toContain('500002 bytes');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('refuses a missing workflow file', () => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wf-missing-')));
      try {
        writeFileSync(join(dir, 'AGENTS.md'), '# A\n');
        writeFileSync(join(dir, 'CLAUDE.md'), '# C\n\n@AGENTS.md\n');
        const r = run(['rulebook'], '', dir);
        expect(r.code).toBe(1);
        expect(r.out).toContain('.github/workflows/ci.yml is missing');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

describe('Claude PreToolUse hook (.claude/hooks/guard-bash.mjs)', () => {
  const hook = (command: string) => spawnSync('node', [CLAUDE_HOOK], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }), encoding: 'utf-8' }).status;
  it.each([
    'git add -A', 'git add .', 'git add .serena/x.yml', 'git commit -am "x"', 'git commit -m x --no-verify',
    `git commit -m "feat: x\n\n${ATTRIBUTION}"`, 'git push origin main', 'git push origin HEAD:main',
    'git push --force origin feat', 'git push --force-with-lease origin feat', 'git push origin +feat', 'git worktree add /tmp/w',
    // Reviewer findings 2026-12-17: an option value is not the path; clustered short flags.
    'git worktree add -b br /tmp/x', 'git worktree add -B br /private/tmp/x', 'git commit -nm "x"', 'git add ./',
    'git commit -m "x" -m "Co-Authored-By: Claude <noreply@anthropic.com>"',
    `git commit -F - <<'EOF'\nfeat: x\n\n${ATTRIBUTION}\nEOF`,
    'FOO="a b" git add -A', 'command git add -A', 'env FOO=bar git add -A', 'sudo -u owner git add -A',
    'echo git add -A && git add -A', 'git -C repo -c core.foo=bar add -A',
    'timeout 5s git add -A', 'timeout --signal TERM 5s git add -A',
    '> /dev/null git add -A', '2>/dev/null git add -A', '2>&1 git add -A',
    '( git add -A )', '( echo ok; git add -A )',
    'true && ( git add -A )', 'builtin command git add -A',
    "bash 0<<'EOF'\ngit add -A\nEOF",
    "bash <<'EOF'\ngit add -A\nEOF",
    "cat <<'EOF' | bash -s\ngit push --force origin x\nEOF",
    "sh <<-'EOF'\n\tgit commit -am x\n\tEOF",
    "bash -s -- argument <<'EOF'\ncommand git add -A\nEOF",
  ])('blocks %s', command => expect(hook(command)).toBe(2));
  it.each([
    'git add scripts/a.mjs', 'git commit -m "docs: update CLAUDE.md"', 'git push -u origin claude/x', 'git log main..HEAD',
    'git worktree add .claude/worktrees/x', 'npm run test',
    // Words inside a quoted message or a heredoc body are not commands.
    'git commit -m "docs: never git add -A; never git push origin main"',
    "git commit -F - <<'EOF'\ndocs: explain why git push --force origin x is refused\n\ngit add -A is refused too\nEOF",
    'git commit -m "docs: the hook refuses Co-Authored-By: Claude trailers"',
    'echo "git add -A"',
    'echo git add -A', 'printf %s git push --force origin x',
    'echo git add -A && git log main..HEAD',
    'timeout 5s echo git add -A', '> /dev/null echo git add -A', '( echo git add -A )',
    "bash 3<<'EOF'\ngit add -A\nEOF",
    "cat <<'EOF'\ngit add -A\nEOF",
    "cat <<'EOF' || bash\ngit add -A\nEOF",
    "bash -c 'read data' <<'EOF'\ngit add -A\nEOF",
    "bash script.sh -s <<'EOF'\ngit add -A\nEOF",
    "echo harmless\\; git add -A",
  ])('allows %s', command => expect(hook(command)).toBe(0));
});
