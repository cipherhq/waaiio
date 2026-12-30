/** #1666 r5 F1, S9, S13 and the lane's workflow rules: .github/workflows/live-robot.yml. */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';

const raw = readFileSync('.github/workflows/live-robot.yml', 'utf8');
type Step = { name?: string; uses?: string; run?: string; env?: Record<string, string>; if?: string; with?: Record<string, unknown> };
type Job = { if?: string; needs?: string[]; environment?: string; steps: Step[]; outputs?: Record<string, string>; permissions?: unknown };
const wf = yaml.load(raw) as { on: Record<string, unknown>; permissions: Record<string, string>; jobs: Record<string, Job> };
const GATE = "vars.LIVE_ROBOT_SCHEDULE_ON == 'true'";

describe('live-robot.yml', () => {
  it('runs daily at 05:00 UTC and by hand, and on nothing else', () => {
    expect(Object.keys(wf.on).sort()).toEqual(['schedule', 'workflow_dispatch']);
    expect(wf.on.schedule).toEqual([{ cron: '0 5 * * *' }]);
    expect(raw.replace(/^\s*#.*$/gm, '')).not.toMatch(/pull_request|issue_comment|workflow_run/);
  });

  it('keeps the timer off until the Owner switches the repository variable on', () => {
    for (const job of Object.values(wf.jobs)) {
      expect(job.if).toContain(GATE);
      expect(job.if).toContain("github.event_name == 'workflow_dispatch'");
    }
  });

  it('declares read-only token permissions and no job widens them', () => {
    expect(wf.permissions).toEqual({ contents: 'read' });
    for (const job of Object.values(wf.jobs)) expect(job.permissions).toBeUndefined();
  });

  it('pins every action by full SHA and checks out without persisting credentials', () => {
    for (const job of Object.values(wf.jobs)) for (const s of job.steps) {
      if (!s.uses) continue;
      expect(s.uses).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
      if (s.uses.startsWith('actions/checkout@')) expect(s.with?.['persist-credentials']).toBe(false);
    }
  });

  it('gives a secret only to the report job, by name, from the live-robot environment, with no install scripts', () => {
    const secretRefs = [...raw.matchAll(/secrets\.([A-Z0-9_]+)/g)].map(m => m[1]);
    expect(secretRefs).toEqual(['ROBOT_ALERT_TOKEN_LIVE_ROBOT']);
    expect(wf.jobs.report.environment).toBe('live-robot');
    expect(wf.jobs.j3.environment).toBeUndefined();
    expect(JSON.stringify(wf.jobs.j3)).not.toMatch(/secrets\./);
    for (const job of Object.values(wf.jobs)) {
      const runs = job.steps.map(s => s.run ?? '').join('\n');
      expect(runs).toMatch(/npm ci --ignore-scripts/);
      expect(runs).not.toMatch(/npm ci(?! --ignore-scripts)/);
    }
    expect(raw).not.toMatch(/echo[^\n]*\$\{?ROBOT_ALERT/);
  });

  it('runs J3 only for now (J1 waits for the capture switch, S13), and reports after it whatever happened', () => {
    expect(Object.keys(wf.jobs).sort()).toEqual(['j3', 'report']);
    expect(wf.jobs.report.needs).toEqual(['j3']);
    expect(wf.jobs.report.if).toMatch(/^always\(\) && /);
    const run = wf.jobs.j3.steps.find(s => s.name?.startsWith('Run J3'))!;
    expect(run.run).toContain('e2e/robot/production-pages.spec.ts');
    expect(run.run).toContain('--config=e2e/robot/playwright.robot.config.ts');
  });

  it('passes only allowlisted check results between jobs and deletes the raw report', () => {
    const checks = wf.jobs.j3.steps.find(s => s.name === 'Allowlisted check results')!;
    expect(checks.if).toBe('always()');
    expect(checks.run).toContain('scripts/robot/report-run.ts checks');
    expect(checks.run).toMatch(/trap 'rm -f -- "\$RAW"/);
    expect(raw).not.toMatch(/upload-artifact/);
    expect(wf.jobs.j3.outputs).toEqual({ checks: '${{ steps.checks.outputs.checks }}' });
    // F11: the non-GET labels go to the run summary through the strict writes command, then the file is deleted.
    const run = wf.jobs.j3.steps.find(s => s.name?.startsWith('Run J3'))!;
    expect(run.env?.ROBOT_WRITES_FILE).toBe('${{ runner.temp }}/j3-writes.txt');
    expect(checks.run).toContain('npx tsx scripts/robot/report-run.ts writes "$WRITES" >> "$GITHUB_STEP_SUMMARY"');
    expect(checks.run).toMatch(/trap 'rm -f -- "\$RAW" "\$WRITES"/);
  });

  it('guards the J3 job against any secret, including the alert variables', () => {
    const guard = wf.jobs.j3.steps.find(s => s.name?.startsWith('Guard'))!.run!;
    for (const v of ['ROBOT_ALERT_TOKEN_LIVE_ROBOT', 'ROBOT_ALERT_WHATSAPP_TO', 'SUPABASE_SERVICE_ROLE_KEY', 'STRIPE_SECRET_KEY', 'PAYSTACK_SECRET_KEY'])
      expect(guard).toContain(v);
  });
});
