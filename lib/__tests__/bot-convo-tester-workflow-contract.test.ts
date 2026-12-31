/**
 * #1665 r7 F1, F2, F3, F16, S9, S10, S18: contract of .github/workflows/bot-convo-tester.yml.
 * Static analysis only; no live calls.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
const { load: parseYaml } = require('js-yaml') as { load: (source: string) => unknown };

type Step = { name?: string; id?: string; uses?: string; run?: string; env?: Record<string, string>; if?: string; with?: Record<string, unknown> };
type Job = { if?: string; needs?: string | string[]; environment?: string; permissions?: Record<string, string>; outputs?: Record<string, string>; 'timeout-minutes'?: number; steps: Step[] };
type Input = { required?: boolean; default?: unknown; type?: string };

const root = resolve(__dirname, '../..');
const raw = readFileSync(resolve(root, '.github/workflows/bot-convo-tester.yml'), 'utf8');
const wf = parseYaml(raw) as { on: Record<string, { inputs?: Record<string, Input> }>; permissions: Record<string, string>; concurrency: Record<string, unknown>; jobs: Record<string, Job> };
const code = raw.replace(/^\s*#.*$/gm, '');
const secretsOf = (job: Job) => [...JSON.stringify(job).matchAll(/secrets\.([A-Z0-9_]+)/g)].map(m => m[1]).sort();

/** The variables Staging QA's "no dangerous secrets" guard refuses (S18 keeps that list intact here). */
function stagingQaGuardList(): string[] {
  const qa = parseYaml(readFileSync(resolve(root, '.github/workflows/staging-qa.yml'), 'utf8')) as { jobs: Record<string, Job> };
  const step = Object.values(qa.jobs).flatMap(j => j.steps).find(s => s.name === 'Guard — no dangerous secrets in environment');
  const list = /for VAR in([\s\S]*?); do/.exec(step?.run ?? '')?.[1] ?? '';
  return list.replace(/\\/g, ' ').split(/\s+/).filter(Boolean);
}

describe('bot-convo-tester.yml', () => {
  it('F1/F2: runs only by hand, with the staging URL, the exact SHA and the canary switch; no automatic trigger yet', () => {
    expect(Object.keys(wf.on)).toEqual(['workflow_dispatch']);
    const inputs = wf.on.workflow_dispatch.inputs!;
    expect(Object.keys(inputs).sort()).toEqual(['canary', 'deployment_sha', 'staging_url']);
    expect(inputs.deployment_sha).toMatchObject({ required: true, type: 'string' });
    expect(inputs.staging_url).toMatchObject({ required: true, default: 'https://staging.waaiio.com' });
    expect(inputs.canary).toMatchObject({ type: 'boolean', default: false });
    expect(code).not.toMatch(/workflow_run|pull_request|issue_comment|schedule:|push:/);
  });

  it('S9: one run at a time, read-only token, a 20-minute limit, secrets only from the bot-convo-tester environment', () => {
    expect(wf.permissions).toEqual({ contents: 'read' });
    expect(wf.concurrency).toEqual({ group: 'bot-convo-tester', 'cancel-in-progress': false });
    expect(Object.keys(wf.jobs).sort()).toEqual(['chats', 'issue']);
    expect(wf.jobs.chats.environment).toBe('bot-convo-tester');
    expect(wf.jobs.chats['timeout-minutes']).toBeLessThanOrEqual(20);
    expect(wf.jobs.chats.permissions).toBeUndefined();
    expect(secretsOf(wf.jobs.chats)).toEqual(['BOT_CAPTURE_READ_TOKEN_CONVO_TESTER', 'CONVO_TESTER_SIGNING_KEY', 'ROBOT_ALERT_TOKEN_CONVO_TESTER']);
    // The secrets reach only the step that runs the chats; nothing echoes them.
    for (const s of wf.jobs.chats.steps) if (s.id !== 'run') expect(JSON.stringify(s)).not.toMatch(/secrets\./);
    expect(raw).not.toMatch(/echo[^\n]*\$\{?(CONVO_TESTER_SIGNING_KEY|BOT_CAPTURE_READ_TOKEN|ROBOT_ALERT_TOKEN)/);
  });

  it('S18: the chats job refuses every variable on Staging QA\'s dangerous-secrets list, and the other robot\'s tokens', () => {
    const list = stagingQaGuardList();
    expect(list.length).toBeGreaterThanOrEqual(25);
    const guard = wf.jobs.chats.steps.find(s => s.name?.startsWith('Guard'))!.run!;
    for (const v of [...list, 'ROBOT_ALERT_TOKEN_LIVE_ROBOT', 'BOT_CAPTURE_READ_TOKEN_LIVE_ROBOT', 'ROBOT_ALERT_WHATSAPP_TO']) expect(guard).toContain(` ${v} `);
    // The guard runs before the chats, and the signing key is never named META_APP_SECRET here.
    const names = wf.jobs.chats.steps.map(s => s.name ?? '');
    expect(names.findIndex(n => n.startsWith('Guard'))).toBeLessThan(names.findIndex(n => n.startsWith('Run the chats')));
    expect(JSON.stringify(wf.jobs.chats.steps.find(s => s.id === 'run'))).not.toContain('META_APP_SECRET');
  });

  it('F3: inputs reach the run script through env only, never interpolated into a shell line', () => {
    const run = wf.jobs.chats.steps.find(s => s.id === 'run')!;
    expect(run.run).toBe('npx tsx scripts/bot-convo-tester/run.ts');
    expect(run.env).toMatchObject({ STAGING_URL: '${{ inputs.staging_url }}', DEPLOYMENT_SHA: '${{ inputs.deployment_sha }}', CANARY: '${{ inputs.canary }}' });
    for (const job of Object.values(wf.jobs)) for (const s of job.steps) expect(s.run ?? '').not.toMatch(/\$\{\{\s*(inputs|github\.event|needs)\./);
  });

  it('pins every action by SHA, checks out without credentials and runs no install scripts', () => {
    for (const job of Object.values(wf.jobs)) for (const s of job.steps) {
      if (s.uses) expect(s.uses).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
      if (s.uses?.startsWith('actions/checkout@')) expect(s.with?.['persist-credentials']).toBe(false);
    }
    const runs = wf.jobs.chats.steps.map(s => s.run ?? '').join('\n');
    expect(runs).toMatch(/npm ci --ignore-scripts/);
    expect(runs).not.toMatch(/npm ci(?! --ignore-scripts)/);
  });

  it('S10: one issue per failing run from a job with no secret or environment, never for a canary run', () => {
    const issue = wf.jobs.issue;
    expect(issue.needs).toBe('chats');
    expect(issue.environment).toBeUndefined();
    expect(issue.permissions).toEqual({ 'issues': 'write' });
    expect(secretsOf(issue)).toEqual([]);
    expect(issue.if).toContain("needs.chats.outputs.issue_title != ''");
    expect(issue.if).toContain('inputs.canary != true');
    expect(wf.jobs.chats.outputs).toEqual({ issue_title: '${{ steps.run.outputs.issue_title }}' });
    const step = issue.steps[0];
    expect(step.env?.TITLE).toBe('${{ needs.chats.outputs.issue_title }}');
    // The title is checked against the one format before use, and an open issue for the same build is reused.
    expect(step.run).toContain("grep -Eqx 'Bot convo tester: [0-9]+ failing chats? @ [0-9a-f]{8}'");
    expect(step.run).toContain('gh issue comment "$EXISTING"');
  });

  it('F16: the workflow names no phone number (no digit run of 8 or more outside the reserved range)', () => {
    // Pinned action SHAs are hex, not phone numbers: strip them, then look at everything else.
    const text = raw.replace(/@[0-9a-f]{40}/g, '@SHA');
    expect([...text.matchAll(/\+?\d(?:[ .()-]{0,2}\d){7,}/g)].map(m => m[0])).toEqual([]);
  });
});
