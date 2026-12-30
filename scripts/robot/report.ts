/**
 * Live app robot reporter (#1666 r5 F5, F6, F8, S11 b). Turns the robot's check results into one
 * report to the shared alert route.
 *
 * - Every Playwright test of the robot carries one check id from LIVE_ROBOT_CHECKS in its title,
 *   in square brackets, e.g. "home, pricing, sign-in and directory load [j3:pages]".
 * - F5: each test gets one retry. A test that passed on its retry counts as passed.
 * - A journey job that ended without results (it crashed before its tests ran) counts as its
 *   journey id failed, e.g. `j3`, so a broken run is never reported as healthy.
 * - F6: one report per run. Any failure → one `failed` report naming every failing check. A failed
 *   staging check makes the run "staging" (with the deployed build); otherwise "production".
 * - F8: every check passed → `heartbeat` only, which never sends a WhatsApp.
 *
 * Only allowlisted fields leave this module: check ids, pass/fail, counts, `where`, the build SHA
 * and the run link. No error text, URL or page content is ever reported.
 */
import { LIVE_ROBOT_CHECKS, RUN_URL_PATTERN } from '../../lib/robot-alert/contract';

export type LiveRobotCheck = (typeof LIVE_ROBOT_CHECKS)[number];
export type CheckStatus = 'passed' | 'failed';
export interface CheckResult { id: LiveRobotCheck; status: CheckStatus }

/** The production alert route. Staging deploys of it always refuse (no variables there). */
export const ALERT_URL = 'https://www.waaiio.com/api/internal/robot-alert';

/** Where each journey runs. J3 is production pages only (Owner Q1); J1 and J2 pay on staging. */
export const JOURNEY_WHERE: Record<'j1' | 'j2' | 'j3', 'staging' | 'production'> = { j1: 'staging', j2: 'staging', j3: 'production' };

const ID_IN_TITLE = /\[(j[123](?::[a-z-]+)?)\]\s*$/;

/** The check id at the end of a test title, or null when there is none or it is not a known id. */
export function checkIdFromTitle(title: string): LiveRobotCheck | null {
  const m = ID_IN_TITLE.exec(title);
  if (!m) return null;
  return (LIVE_ROBOT_CHECKS as readonly string[]).includes(m[1]) ? (m[1] as LiveRobotCheck) : null;
}

interface PwResult { status?: string }
interface PwTest { results?: PwResult[]; status?: string }
interface PwSpec { title?: string; tests?: PwTest[] }
interface PwSuite { title?: string; specs?: PwSpec[]; suites?: PwSuite[] }
interface PwReport { suites?: PwSuite[] }

/**
 * Reads a Playwright JSON report into check results. A test passes when its last attempt passed
 * (so a pass on the one retry counts, F5). Skipped tests are left out: they did not run.
 * A test without a known check id makes the whole report unusable: it throws, so the job fails.
 */
export function checksFromPlaywrightReport(report: unknown): CheckResult[] {
  const out: CheckResult[] = [];
  const walk = (suite: PwSuite) => {
    for (const spec of suite.specs ?? []) {
      const id = checkIdFromTitle(spec.title ?? '');
      if (!id) throw new Error('Robot test without a known check id in its title');
      for (const test of spec.tests ?? []) {
        const results = test.results ?? [];
        const lastStatus = results.at(-1)?.status;
        if (lastStatus === 'skipped' || (results.length === 0 && test.status === 'skipped')) continue;
        out.push({ id, status: lastStatus === 'passed' ? 'passed' : 'failed' });
      }
    }
    for (const child of suite.suites ?? []) walk(child);
  };
  for (const suite of (report as PwReport)?.suites ?? []) walk(suite);
  return out;
}

/** One result per check id: failed if any of its tests failed. */
export function mergeChecks(results: CheckResult[]): CheckResult[] {
  const byId = new Map<LiveRobotCheck, CheckStatus>();
  for (const r of results) {
    if (byId.get(r.id) !== 'failed') byId.set(r.id, r.status);
  }
  return LIVE_ROBOT_CHECKS.filter(id => byId.has(id)).map(id => ({ id, status: byId.get(id)! }));
}

export interface JourneyOutcome {
  journey: 'j1' | 'j2' | 'j3';
  /** The job's own result: success, failure, cancelled or skipped. */
  jobResult: string;
  /** The checks the job reported, or null when it produced none. */
  checks: CheckResult[] | null;
}

/** All checks of the run. A journey that ran but reported nothing counts as its journey id failed. */
export function runChecks(journeys: JourneyOutcome[]): CheckResult[] {
  const all: CheckResult[] = [];
  for (const j of journeys) {
    if (j.jobResult === 'skipped') continue;
    if (!j.checks || j.checks.length === 0) {
      all.push({ id: j.journey, status: 'failed' });
      continue;
    }
    all.push(...j.checks);
    if (j.jobResult !== 'success' && !j.checks.some(c => c.status === 'failed')) {
      // The job failed outside its tests (a guard or setup step after them): never report it healthy.
      all.push({ id: j.journey, status: 'failed' });
    }
  }
  return mergeChecks(all);
}

export type AlertBody =
  | { status: 'heartbeat' }
  | { status: 'failed'; checks: string[]; failed: number; total: number; where: 'staging' | 'production'; build?: string; run_url: string };

const journeyOf = (id: string) => id.slice(0, 2) as 'j1' | 'j2' | 'j3';

/**
 * The one report for this run. Throws when the run has no checks at all (nothing ran, so there is
 * nothing honest to report), when a staging failure has no deployed build, or the run link is not
 * a GitHub Actions run of this repository.
 */
export function buildAlertBody(checks: CheckResult[], opts: { stagingBuild?: string | null; runUrl: string }): AlertBody {
  if (checks.length === 0) throw new Error('No robot checks ran');
  if (checks.length > 50) throw new Error('Too many robot checks');
  const failedIds = checks.filter(c => c.status === 'failed').map(c => c.id);
  if (failedIds.length === 0) return { status: 'heartbeat' };
  if (!RUN_URL_PATTERN.test(opts.runUrl)) throw new Error('Run link is not a GitHub Actions run of this repository');
  const where = failedIds.some(id => JOURNEY_WHERE[journeyOf(id)] === 'staging') ? 'staging' : 'production';
  const body: AlertBody = { status: 'failed', checks: failedIds, failed: failedIds.length, total: checks.length, where, run_url: opts.runUrl };
  if (where === 'staging') {
    if (!opts.stagingBuild || !/^[0-9a-f]{40}$/.test(opts.stagingBuild)) throw new Error('Staging failure without the deployed build SHA');
    body.build = opts.stagingBuild;
  }
  return body;
}

/** The run summary lines (F6: every failing journey and step), with allowlisted content only. */
export function summaryMarkdown(checks: CheckResult[], body: AlertBody): string {
  const lines = ['## Live app robot', '', '| Check | Result |', '|---|---|'];
  for (const c of checks) lines.push(`| \`${c.id}\` | ${c.status === 'passed' ? 'passed' : '**failed**'} |`);
  lines.push('');
  lines.push(body.status === 'heartbeat'
    ? 'All checks passed. Heartbeat sent; no WhatsApp.'
    : `${body.failed} of ${body.total} checks failed on ${body.where}. One WhatsApp alert requested.`);
  return lines.join('\n') + '\n';
}

export type PostOutcome = 'sent' | 'no_token' | 'refused' | 'unreachable';

/**
 * Posts the report once (never retried, so one run asks for at most one WhatsApp). The token is
 * sent only to the fixed production route. Returns an outcome word, never the response body.
 */
export async function postAlert(body: AlertBody, token: string | undefined, fetchImpl: typeof fetch = fetch): Promise<PostOutcome> {
  if (!token || !token.trim()) return 'no_token';
  try {
    const res = await fetchImpl(ALERT_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
    return res.ok ? 'sent' : 'refused';
  } catch {
    return 'unreachable';
  }
}
