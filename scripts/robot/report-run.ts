/**
 * Live app robot: command-line entry for .github/workflows/live-robot.yml (#1666 r5).
 *
 *   tsx scripts/robot/report-run.ts checks <playwright-json-file>
 *     Prints the job's allowlisted check results as one JSON line (for a job output), then deletes
 *     nothing itself: the workflow removes the raw report afterwards.
 *
 *   tsx scripts/robot/report-run.ts writes <labels-file>
 *     Prints J3's non-GET request labels as Markdown for the run summary, safe labels only
 *     (method, origin and path; see safeWriteLabels). A missing file means none were sent.
 *
 *   tsx scripts/robot/report-run.ts report
 *     Reads each journey job's result and checks from the environment, writes the run summary,
 *     posts the one report to the alert route and exits non-zero when any check failed or the
 *     report could not be delivered, so the run is red.
 *
 * Environment for `report`: J1_RESULT/J1_CHECKS, J2_RESULT/J2_CHECKS, J3_RESULT/J3_CHECKS (a missing
 * result counts as skipped), STAGING_BUILD, RUN_URL, ROBOT_ALERT_TOKEN_LIVE_ROBOT, GITHUB_STEP_SUMMARY.
 * Nothing secret is printed.
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { writeLabelsMarkdown } from './production-guard';
import { LIVE_ROBOT_CHECKS } from '../../lib/robot-alert/contract';
import {
  buildAlertBody, checksFromPlaywrightReport, mergeChecks, postAlert, runChecks, summaryMarkdown,
  type CheckResult, type JourneyOutcome,
} from './report';

/** Parses a job output back into check results; anything unexpected → null (the journey counts as failed). */
export function parseChecksOutput(raw: string | undefined): CheckResult[] | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const ok = parsed.every(c => c && typeof c === 'object'
      && (LIVE_ROBOT_CHECKS as readonly string[]).includes((c as CheckResult).id)
      && ((c as CheckResult).status === 'passed' || (c as CheckResult).status === 'failed')
      && Object.keys(c).length === 2);
    return ok ? (parsed as CheckResult[]) : null;
  } catch {
    return null;
  }
}

export async function report(env: NodeJS.ProcessEnv, fetchImpl: typeof fetch = fetch): Promise<{ exitCode: number; lines: string[] }> {
  const journeys: JourneyOutcome[] = (['j1', 'j2', 'j3'] as const).map(j => ({
    journey: j,
    jobResult: env[`${j.toUpperCase()}_RESULT`] || 'skipped',
    checks: parseChecksOutput(env[`${j.toUpperCase()}_CHECKS`]),
  }));
  const checks = runChecks(journeys);
  const lines: string[] = [];
  let body;
  try {
    body = buildAlertBody(checks, { stagingBuild: env.STAGING_BUILD, runUrl: env.RUN_URL ?? '' });
  } catch (e) {
    lines.push(`Robot report not built: ${e instanceof Error ? e.message : 'unknown error'}`);
    return { exitCode: 1, lines };
  }
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, summaryMarkdown(checks, body));

  const outcome = await postAlert(body, env.ROBOT_ALERT_TOKEN_LIVE_ROBOT, fetchImpl);
  const what = body.status === 'heartbeat' ? 'Heartbeat' : 'Failure alert';
  lines.push(outcome === 'sent' ? `${what} delivered to the alert route.`
    : outcome === 'no_token' ? `${what} not sent: the robot alert token is not configured. WhatsApp alert unavailable.`
      : `${what} not delivered (${outcome}). WhatsApp alert unavailable.`);
  if (env.GITHUB_STEP_SUMMARY && outcome !== 'sent') appendFileSync(env.GITHUB_STEP_SUMMARY, `\n**${lines.at(-1)}**\n`);
  const anyFailed = body.status === 'failed';
  return { exitCode: anyFailed || outcome !== 'sent' ? 1 : 0, lines };
}

async function main(argv: string[]) {
  const [cmd, file] = argv;
  if (cmd === 'checks' && file) {
    const checks = mergeChecks(checksFromPlaywrightReport(JSON.parse(readFileSync(file, 'utf8'))));
    process.stdout.write(JSON.stringify(checks) + '\n');
    return 0;
  }
  if (cmd === 'writes' && file) {
    process.stdout.write(writeLabelsMarkdown(existsSync(file) ? readFileSync(file, 'utf8').split('\n') : []));
    return 0;
  }
  if (cmd === 'report') {
    const { exitCode, lines } = await report(process.env);
    for (const l of lines) console.log(l);
    return exitCode;
  }
  console.error('usage: report-run.ts checks <file> | writes <file> | report');
  return 2;
}

if (process.argv[1] && /report-run\.ts$/.test(process.argv[1])) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }, () => { process.exitCode = 1; });
}
