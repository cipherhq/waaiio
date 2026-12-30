/**
 * Shared contract of the robot-alert route (#1666 r5 S11), used by the route, the daily
 * "stopped" check, the live robot's reporter (#1666 slice 3) and the conversation tester (#1665 S14).
 * No server imports: the reporters run in GitHub Actions.
 *
 * The robot is never in the body: the route decides it from which per-robot token matched (S11 a).
 * Nothing free-text reaches WhatsApp: every template parameter is built here from fixed labels,
 * integers, a 7-character build id and a run link matching an exact pattern (S11 b).
 */

export const ROBOTS = ['live-robot', 'convo-tester'] as const;
export type Robot = (typeof ROBOTS)[number];

/** Template {{1}}: the robot's name as the Owner reads it (Owner Q5 answer, option A). */
export const ROBOT_LABEL: Record<Robot, string> = {
  'live-robot': 'Daily app robot',
  'convo-tester': 'Chat tester',
};

/**
 * Check ids a robot may report as failing. The live robot reports a journey (j1 food order,
 * j2 salon booking, j3 production pages) or one of its fixed steps; the tester reports c01–c20.
 */
export const LIVE_ROBOT_CHECKS = [
  'j1', 'j1:menu-photo', 'j1:order', 'j1:checkout-code', 'j1:payment', 'j1:dashboard',
  'j2', 'j2:booking', 'j2:email-code', 'j2:payment', 'j2:dashboard',
  'j3', 'j3:pages', 'j3:health',
] as const;
export const CONVO_TESTER_CHECKS = Array.from({ length: 20 }, (_, i) => `c${String(i + 1).padStart(2, '0')}`);
const CHECKS: Record<Robot, readonly string[]> = { 'live-robot': LIVE_ROBOT_CHECKS, 'convo-tester': CONVO_TESTER_CHECKS };

/** Meta utility templates (Owner Q5 answer: two templates, no all-clear message). Language `en`, as sendPlatformTemplate sends. */
export const FAILED_TEMPLATE = 'waaiio_robot_failed';
export const STOPPED_TEMPLATE = 'waaiio_robot_stopped';
export const ROBOT_ALERT_TEMPLATES = [
  {
    name: FAILED_TEMPLATE,
    category: 'UTILITY',
    language: 'en',
    body: 'Waaiio test robot: {{1}}. {{2}} of {{3}} checks failed on {{4}}. Report: {{5}}',
    example: ['Daily app robot', '1', '3', 'staging build 1a2b3c4', 'https://github.com/cipherhq/waaiio/actions/runs/123456789'],
  },
  {
    name: STOPPED_TEMPLATE,
    category: 'UTILITY',
    language: 'en',
    body: 'Waaiio test robot: {{1}} has not run since {{2}}. Please check GitHub Actions.',
    example: ['Daily app robot', '29 Dec 2026, 05:04 UTC'],
  },
] as const;

export const RUN_URL_PATTERN = /^https:\/\/github\.com\/cipherhq\/waaiio\/actions\/runs\/\d+(\/attempts\/\d+)?$/;
const BUILD_PATTERN = /^[0-9a-f]{40}$/;
const FIELDS = new Set(['status', 'checks', 'failed', 'total', 'where', 'build', 'run_url']);

export type AlertBody =
  | { status: 'heartbeat' }
  | { status: 'failed'; checks: string[]; failed: number; total: number; where: 'staging' | 'production'; build?: string; run_url: string };

const isInt = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

/**
 * The only bodies the route accepts (S11 b). Anything else (an unknown field such as `robot`,
 * an unknown status or check id, counts out of range, a staging report without a 40-hex build,
 * a run link with extra path or query text) is null, and the route answers 400.
 */
export function parseAlertBody(robot: Robot, raw: unknown): AlertBody | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const body = raw as Record<string, unknown>;
  if (Object.keys(body).some(k => !FIELDS.has(k))) return null;

  if (body.status === 'heartbeat') {
    // Heartbeat: live robot only, and nothing else in the body (S11 c).
    if (robot !== 'live-robot' || Object.keys(body).length !== 1) return null;
    return { status: 'heartbeat' };
  }
  if (body.status !== 'failed') return null;

  const { checks, failed, total, where, build, run_url: runUrl } = body;
  if (!isInt(total, 1, 50) || !isInt(failed, 1, total)) return null;
  if (!Array.isArray(checks) || checks.length !== failed || new Set(checks).size !== checks.length) return null;
  if (!checks.every(c => typeof c === 'string' && CHECKS[robot].includes(c))) return null;
  if (where !== 'staging' && where !== 'production') return null;
  if (build !== undefined && (typeof build !== 'string' || !BUILD_PATTERN.test(build))) return null;
  if (where === 'staging' && build === undefined) return null;
  if (typeof runUrl !== 'string' || !RUN_URL_PATTERN.test(runUrl)) return null;

  return { status: 'failed', checks: checks as string[], failed, total, where, ...(build ? { build } : {}), run_url: runUrl };
}

/** Body parameters of the "failed" template, in order {{1}}–{{5}}. */
export function failedTemplateParams(robot: Robot, body: Extract<AlertBody, { status: 'failed' }>): string[] {
  const place = body.where === 'staging' ? `staging build ${body.build!.slice(0, 7)}` : 'production';
  return [ROBOT_LABEL[robot], String(body.failed), String(body.total), place, body.run_url];
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Body parameters of the "stopped" template: the live robot's name and its last run, e.g. "29 Dec 2026, 05:04 UTC". */
export function stoppedTemplateParams(lastHeartbeat: Date): string[] {
  // Built by hand, not with Intl, so the wording never changes with the runtime's ICU data.
  const d = lastHeartbeat;
  const pad = (n: number) => String(n).padStart(2, '0');
  const when = `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  return [ROBOT_LABEL['live-robot'], `${when} UTC`];
}
