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

  it('gives each secret, by name, only to the job that needs it, from the live-robot environment, with no install scripts', () => {
    const refs = (job: Job) => [...JSON.stringify(job).matchAll(/secrets\.([A-Z0-9_]+)/g)].map(m => m[1]).sort();
    expect(refs(wf.jobs.report)).toEqual(['ROBOT_ALERT_TOKEN_LIVE_ROBOT']);
    expect(refs(wf.jobs.j2)).toEqual(['ROBOT_INBOX_APP_PASSWORD', 'ROBOT_INBOX_USER', 'ROBOT_QA_SALON_EMAIL', 'ROBOT_QA_SALON_PASSWORD']);
    expect(refs(wf.jobs.j3)).toEqual([]);
    expect(wf.jobs.report.environment).toBe('live-robot');
    expect(wf.jobs.j2.environment).toBe('live-robot');
    expect(wf.jobs.j3.environment).toBeUndefined();
    for (const job of Object.values(wf.jobs)) {
      const runs = job.steps.map(s => s.run ?? '').join('\n');
      expect(runs).toMatch(/npm ci --ignore-scripts/);
      expect(runs).not.toMatch(/npm ci(?! --ignore-scripts)/);
    }
    // J2's secrets reach only the step that runs the journey.
    for (const s of wf.jobs.j2.steps) if (!s.name?.startsWith('Run J2')) expect(JSON.stringify(s)).not.toMatch(/secrets\./);
    expect(raw).not.toMatch(/echo[^\n]*\$\{?(ROBOT_ALERT|ROBOT_INBOX|ROBOT_QA_SALON)/);
  });

  it('runs J2 and J3 (J1 waits for the capture switch, S13), and reports after both whatever happened', () => {
    expect(Object.keys(wf.jobs).sort()).toEqual(['j2', 'j3', 'report']);
    expect(wf.jobs.report.needs).toEqual(['j2', 'j3']);
    expect(wf.jobs.report.if).toMatch(/^always\(\) && /);
    for (const [job, spec] of [['j2', 'salon-booking'], ['j3', 'production-pages']] as const) {
      const run = wf.jobs[job].steps.find(s => s.name?.startsWith(`Run ${job.toUpperCase()}`))!;
      expect(run.run).toContain(`e2e/robot/${spec}.spec.ts`);
      expect(run.run).toContain('--config=e2e/robot/playwright.robot.config.ts');
    }
    const report = wf.jobs.report.steps.find(s => s.name?.startsWith('Report'))!;
    expect(report.env).toMatchObject({ J2_RESULT: '${{ needs.j2.result }}', J2_CHECKS: '${{ needs.j2.outputs.checks }}', STAGING_BUILD: '${{ needs.j2.outputs.staging_build }}' });
    expect(raw).not.toMatch(/J1_RESULT|J1_CHECKS/);
  });

  it('passes only allowlisted check results (and a checked build SHA) between jobs and deletes the raw report', () => {
    for (const job of ['j2', 'j3']) {
      const checks = wf.jobs[job].steps.find(s => s.name === 'Allowlisted check results')!;
      expect(checks.if).toBe('always()');
      expect(checks.run).toContain('scripts/robot/report-run.ts checks');
      expect(checks.run).toMatch(/trap 'rm -f -- "\$RAW"/);
    }
    expect(raw).not.toMatch(/upload-artifact/);
    expect(wf.jobs.j3.outputs).toEqual({ checks: '${{ steps.checks.outputs.checks }}' });
    expect(wf.jobs.j2.outputs).toEqual({ checks: '${{ steps.checks.outputs.checks }}', staging_build: '${{ steps.checks.outputs.staging_build }}' });
    expect(wf.jobs.j2.steps.find(s => s.name === 'Allowlisted check results')!.run).toContain("grep -Eqx '[0-9a-f]{40}'");
    // F11: the non-GET labels go to the run summary through the strict writes command, then the file is deleted.
    const j3Checks = wf.jobs.j3.steps.find(s => s.name === 'Allowlisted check results')!;
    const run = wf.jobs.j3.steps.find(s => s.name?.startsWith('Run J3'))!;
    expect(run.env?.ROBOT_WRITES_FILE).toBe('${{ runner.temp }}/j3-writes.txt');
    expect(j3Checks.run).toContain('npx tsx scripts/robot/report-run.ts writes "$WRITES" >> "$GITHUB_STEP_SUMMARY"');
    expect(j3Checks.run).toMatch(/trap 'rm -f -- "\$RAW" "\$WRITES"/);
  });

  it('guards the J2 and J3 jobs against platform secrets, including the alert variables', () => {
    for (const job of ['j2', 'j3']) {
      const guard = wf.jobs[job].steps.find(s => s.name?.startsWith('Guard'))!.run!;
      for (const v of ['ROBOT_ALERT_TOKEN_LIVE_ROBOT', 'ROBOT_ALERT_WHATSAPP_TO', 'SUPABASE_SERVICE_ROLE_KEY', 'STRIPE_SECRET_KEY', 'PAYSTACK_SECRET_KEY'])
        expect(guard).toContain(v);
    }
  });
});
