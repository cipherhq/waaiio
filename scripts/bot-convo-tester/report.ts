/**
 * Conversation tester report and Owner alert (#1665 r7 F14, F16, S10, S14, B4).
 *
 * - Summary: a markdown table (chat, area, result, failing step) plus, per failure, the step,
 *   what the customer sent, what was expected and what the bot actually sent.
 * - Artifact: JSON with full turn transcripts. Every string value is scrubbed: any run of 8+
 *   digits (also written with spaces, dashes, dots or brackets) that is not a number in this
 *   tester's reserved range is removed, so no real phone number can leave in a report.
 * - Issue: one per failing run, titled "Bot convo tester: N failing chats @ <sha8>" (deduped by
 *   that title in the workflow).
 * - Alert: one request to the shared robot-alert route (#1666), built and validated with the
 *   route's own contract (lib/robot-alert/contract.ts) and posted with the live robot's
 *   `postAlert` (scripts/robot/report.ts): fixed fields only, never retried, no heartbeat.
 * - Canary (`canary=true`): labelled CANARY, opens no issue and sends no alert; it passes only when
 *   c00 fails as designed and every other chat passes (B4).
 */
import { RUN_URL_PATTERN, parseAlertBody, type AlertBody } from '../../lib/robot-alert/contract';
import { inSubRange } from '../../lib/bot-capture/reserved-range';
import { postAlert, type PostOutcome } from '../robot/report';
import type { CapturedReply, ChatResult, StepInput } from './types';

export const CANARY_CHAT = 'c00';

export interface RunContext {
  sha: string;
  runUrl: string;
  canary: boolean;
}

export interface RunVerdict {
  passed: boolean;
  /** Real chats (c01–c20) that did not pass: failed, blocked or fixture missing. */
  failing: ChatResult[];
  /** Canary only: did c00 fail as designed? */
  canaryCaught?: boolean;
}

const realChats = (results: ChatResult[]) => results.filter(r => r.id !== CANARY_CHAT);

export function verdict(results: ChatResult[], ctx: Pick<RunContext, 'canary'>): RunVerdict {
  const failing = realChats(results).filter(r => r.result !== 'passed');
  if (!ctx.canary) {
    return { passed: results.length > 0 && failing.length === 0 && !results.some(r => r.id === CANARY_CHAT), failing };
  }
  const canary = results.find(r => r.id === CANARY_CHAT);
  // Caught only by a real mismatch at a scripted step: never the step-0 reset, never a runner error.
  const canaryCaught = canary?.result === 'failed' && canary.step !== undefined && canary.step >= 1
    && !(canary.reason ?? '').startsWith('runner error');
  return { passed: canaryCaught && failing.length === 0 && realChats(results).length > 0, failing, canaryCaught };
}

export const issueTitle = (failingCount: number, sha: string) =>
  `Bot convo tester: ${failingCount} failing chat${failingCount === 1 ? '' : 's'} @ ${sha.slice(0, 8)}`;

/** 8+ digits, optionally written with spaces, dashes, dots or brackets between them (+234 801-234 5678). */
const PHONE_LIKE = /\+?\d(?:[ .()-]{0,2}\d){7,}/g;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Removes every phone-like digit run that is not a number in this tester's reserved range (F16). */
export function redactNumbers(s: string): string {
  return s.replace(PHONE_LIKE, m => (inSubRange(m, 'convo-tester') || ISO_DATE.test(m) ? m : '[number removed]'));
}

/** Redacts every string value, keeping keys and non-string values (ids, `seq`) as they are. */
function redactStrings(value: unknown): unknown {
  if (typeof value === 'string') return redactNumbers(value);
  if (Array.isArray(value)) return value.map(redactStrings);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, redactStrings(v)]));
  }
  return value;
}

/** One markdown table cell: backslashes escaped first, then pipes, so bot text cannot break the table. */
export const cell = (s: string) => redactNumbers(s).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();

function sentLabel(input: StepInput): string {
  if (input.kind === 'text') return `typed "${input.text}"`;
  if (input.kind === 'pay' && input.card === 'expire') return 'let the payment link expire (in-process only)';
  if (input.kind === 'pay') return `paid the link with the ${input.card === 'success' ? 'success' : 'declined'} test card`;
  return `${input.kind === 'button' ? 'tapped button' : 'picked row'} \`${input.id}\``;
}

function replyLabel(r: CapturedReply): string {
  const parts: string[] = [r.type];
  if (r.text) parts.push(`"${r.text.slice(0, 160)}"`);
  if (r.buttons?.length) parts.push(`buttons [${r.buttons.map(b => b.id).join(', ')}]`);
  if (r.rows?.length) parts.push(`rows [${r.rows.map(x => x.id).join(', ')}]`);
  if (r.footer) parts.push(`footer "${r.footer}"`);
  return parts.join(' ');
}

const RESULT_WORD: Record<ChatResult['result'], string> = {
  passed: 'passed',
  failed: '**failed**',
  blocked: '**blocked**',
  'fixture-missing': '**fixture missing**',
};

export function summaryMarkdown(results: ChatResult[], ctx: RunContext, v: RunVerdict, alertLine?: string): string {
  const out: string[] = [];
  out.push(`## Bot convo tester${ctx.canary ? ' (CANARY)' : ''}`, '');
  out.push(`Build \`${ctx.sha}\` · [run](${ctx.runUrl})`, '');
  out.push('| Chat | Area | Result | Failing step |', '|---|---|---|---|');
  for (const r of results) {
    out.push(`| \`${r.id}\` ${cell(r.title)} | ${r.area} | ${RESULT_WORD[r.result]} | ${r.step ?? ''} |`);
  }
  out.push('');
  for (const r of results.filter(x => x.result !== 'passed')) {
    out.push(`### ${r.id}: ${cell(r.title)}`);
    out.push(`- Result: ${r.result}${r.step !== undefined ? ` at step ${r.step}` : ''}${r.reason ? ` (${cell(r.reason)})` : ''}`);
    const turn = [...r.transcript].reverse().find(t => t.step === r.step);
    if (turn) {
      out.push(`- Customer ${cell(sentLabel(turn.sent))}`);
      if (r.expected) out.push(`- Expected: ${cell(r.expected)}`);
      out.push(`- Bot sent: ${turn.replies.length ? turn.replies.map(x => cell(replyLabel(x))).join(' · ') : 'nothing'}`);
    }
    out.push('');
  }
  // Turns a staging run cannot do (c12's checkout expiry) are recorded as skipped, never as passed.
  const skipped = results.flatMap(r => r.transcript.filter(t => t.skipped).map(t => `${r.id} step ${t.step}`));
  if (skipped.length) out.push(`Skipped here (in-process only, proven by the in-process harness): ${skipped.join(', ')}.`, '');
  if (ctx.canary) {
    out.push(v.canaryCaught ? 'CANARY: c00 failed as designed.' : '**CANARY: c00 was NOT caught. The tester cannot be trusted.**');
  }
  out.push(v.passed ? 'Run passed.' : `Run failed: ${v.failing.length} of ${realChats(results).length} chats did not pass.`);
  if (alertLine) out.push('', alertLine);
  return out.join('\n') + '\n';
}

/** The JSON artifact: full transcripts, reserved numbers only, no secrets or tokens. */
export function artifactJson(results: ChatResult[], ctx: RunContext, v: RunVerdict): string {
  // Only the transcripts are scrubbed: the build SHA and the run link are fixed-format metadata.
  const chats = redactStrings(results) as ChatResult[];
  return JSON.stringify({ label: ctx.canary ? 'CANARY' : 'RUN', build: ctx.sha, run_url: ctx.runUrl, passed: v.passed, chats }, null, 2);
}

/**
 * The alert body for a failed real run (S14), or null when no alert may be sent: a passing run
 * or any canary run. `results` null means the run itself errored before reporting chats; then
 * every planned chat is reported failed, the honest worst case the contract can express.
 */
export function buildTesterAlert(results: ChatResult[] | null, ctx: RunContext, plannedChats: string[]): AlertBody | null {
  if (ctx.canary) return null;
  const real = plannedChats.filter(id => id !== CANARY_CHAT);
  let failing: string[];
  if (results === null) {
    failing = real;
  } else {
    if (verdict(results, ctx).passed) return null;
    failing = realChats(results).filter(r => r.result !== 'passed').map(r => r.id);
  }
  // A failed run with no failing real chat (c00 in a normal run, or no chats) has no chat to name.
  if (failing.length === 0) return null;
  if (!RUN_URL_PATTERN.test(ctx.runUrl)) throw new Error('Run link is not a GitHub Actions run of this repository');
  const body = { status: 'failed', checks: failing, failed: failing.length, total: real.length, where: 'staging', build: ctx.sha, run_url: ctx.runUrl };
  const parsed = parseAlertBody('convo-tester', body);
  if (!parsed) throw new Error('Alert body is outside the robot-alert contract');
  return parsed;
}

const ALERT_LINE: Record<PostOutcome, string> = {
  sent: 'One WhatsApp alert requested.',
  no_token: 'WhatsApp alert unavailable (no alert token in this environment).',
  refused: 'WhatsApp alert unavailable (the alert route refused it).',
  unreachable: 'WhatsApp alert unavailable (the alert route could not be reached).',
};

/**
 * Sends at most one alert for the run and returns the summary line. Never changes the run's
 * pass/fail. No heartbeat is ever sent by this tester (S14).
 */
export async function alertOnce(
  results: ChatResult[] | null,
  ctx: RunContext,
  plannedChats: string[],
  token: string | undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<string | undefined> {
  const body = buildTesterAlert(results, ctx, plannedChats);
  if (!body) {
    if (ctx.canary || results === null || verdict(results, ctx).passed) return undefined;
    return 'No WhatsApp alert: the run failed without a failing chat (the canary chat ran in a normal run, or no chat ran).';
  }
  return ALERT_LINE[await postAlert(body, token, fetchImpl)];
}

