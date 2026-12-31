/**
 * Conversation tester: command-line entry for .github/workflows/bot-convo-tester.yml (#1665 r7 F1,
 * F3, F14, F16, S9, S10, S14).
 *
 *   tsx scripts/bot-convo-tester/run.ts
 *
 * Before the first message (F3, F12, F13, S4), each refusal failing the run (never skipping it):
 * - the target is exactly https://staging.waaiio.com and its deployed build is the input SHA on the
 *   staging Vercel project and the staging database (`verifyStagingIdentity`, as Staging QA does);
 * - the signing key, read token and staging phone number id are set;
 * - every chat's shop is a QA shop (by id and name) and every customer number is in 0100–0189.
 *
 * Then the chats run one after another (F15) through the signed webhook and the capture read-back
 * (transport.ts), paying links on the providers' hosted test checkouts (checkout.ts). Turns marked
 * in-process only are recorded as skipped. Afterwards it writes the run summary, the transcript
 * artifact and, for a failing real run, the issue title (one issue per run, opened by the workflow's
 * issue job), and asks for at most one Owner WhatsApp alert. It exits 0 only when the run passed.
 *
 * Environment: STAGING_URL, DEPLOYMENT_SHA, CANARY ('true' or 'false'), CONVO_TESTER_SIGNING_KEY,
 * BOT_CAPTURE_READ_TOKEN_CONVO_TESTER, CONVO_TESTER_PHONE_NUMBER_ID, ROBOT_ALERT_TOKEN_CONVO_TESTER,
 * RUN_ID, RUN_URL, GITHUB_STEP_SUMMARY, GITHUB_OUTPUT, CONVO_TESTER_ARTIFACT. Nothing secret is printed.
 */
import { appendFileSync, writeFileSync } from 'node:fs';
import { verifyStagingIdentity } from '../../e2e/fixtures/staging-guard';
import { assertRobotStagingTarget } from '../robot/target-guard';
import { chatsForRun } from './chats';
import { createCheckoutPayer, type CheckoutPayer } from './checkout';
import { assertChatShop, assertTesterPhone, assertTesterTarget, phoneForChat } from './guards';
import { alertOnce, artifactJson, CANARY_CHAT, issueTitle, summaryMarkdown, verdict, type RunContext } from './report';
import { runChats } from './runner';
import { createHttpDeps, type FetchLike } from './transport';
import type { ChatResult } from './types';

export interface RunTools {
  /** Returns the deployed build's identity; throws unless it is this SHA on staging. */
  verifyIdentity(originWithSlash: string, sha: string): Promise<{ sha: string }>;
  /** Webhook and read-back requests to staging. */
  fetch: FetchLike;
  /** The alert request to the production robot-alert route. */
  alertFetch: typeof fetch;
  payer: CheckoutPayer;
  write(path: string, text: string): void;
  append(path: string, text: string): void;
  /** The chat runner (tests pass a stand-in; the run uses `runChats`). */
  runChats?: typeof runChats;
}

/** The run's environment (process.env in the workflow). */
export type RunEnv = Record<string, string | undefined>;

const ISSUE_TITLE_LINE = /^Bot convo tester: \d+ failing chats? @ [0-9a-f]{8}$/;

function required(env: RunEnv, name: string): string {
  const v = (env[name] ?? '').trim();
  if (!v) throw new Error(`BLOCKED: ${name} is not set`);
  return v;
}

/** Runs the tester once. Never throws: every outcome becomes the exit code and summary lines. */
export async function runTester(env: RunEnv, tools: RunTools): Promise<{ exitCode: number; lines: string[] }> {
  const lines: string[] = [];
  const canaryRaw = (env.CANARY ?? 'false').trim();
  const canary = canaryRaw === 'true';
  const sha = (env.DEPLOYMENT_SHA ?? '').trim();
  const ctx: RunContext = { sha, runUrl: (env.RUN_URL ?? '').trim(), canary };
  const chats = chatsForRun(canary);
  const planned = chats.map(c => c.id);

  let results: ChatResult[] | null = null;
  let runError = '';
  try {
    if (canaryRaw !== 'true' && canaryRaw !== 'false') throw new Error('FAIL-CLOSED: CANARY must be true or false');
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('FAIL-CLOSED: deployment_sha must be a full 40-hex SHA');
    const origin = assertRobotStagingTarget(env.STAGING_URL ?? '');
    const identity = await tools.verifyIdentity(`${origin}/`, sha);
    assertTesterTarget({ stagingUrl: origin, inputSha: sha, deployedSha: identity.sha });
    const signingKey = required(env, 'CONVO_TESTER_SIGNING_KEY');
    const readToken = required(env, 'BOT_CAPTURE_READ_TOKEN_CONVO_TESTER');
    const phoneNumberId = required(env, 'CONVO_TESTER_PHONE_NUMBER_ID');
    for (const chat of chats) {
      assertChatShop(chat.shop);
      assertTesterPhone(phoneForChat(chat));
    }
    const deps = {
      ...createHttpDeps({ fetch: tools.fetch, origin, signingKey, readToken, phoneNumberId, runId: (env.RUN_ID ?? '').trim() || undefined }),
      pay: tools.payer.pay,
    };
    results = await (tools.runChats ?? runChats)(chats, deps, { inProcess: false });
  } catch (e) {
    // Our own refusals and HTTP statuses only: no response body, key or token is in these messages.
    runError = e instanceof Error ? e.message : 'unknown error';
  } finally {
    await tools.payer.close();
  }

  let alertLine: string | undefined;
  try {
    alertLine = await alertOnce(results, ctx, planned, env.ROBOT_ALERT_TOKEN_CONVO_TESTER, tools.alertFetch);
  } catch (e) {
    alertLine = `WhatsApp alert unavailable (${e instanceof Error ? e.message : 'alert not built'}).`;
  }

  const v = results ? verdict(results, ctx) : { passed: false, failing: [] };
  const summary = results
    ? summaryMarkdown(results, ctx, v, alertLine)
    : `## Bot convo tester${canary ? ' (CANARY)' : ''}\n\nBuild \`${sha || 'unknown'}\`\n\n**Run error before the chats finished: ${runError}**\n${alertLine ? `\n${alertLine}\n` : ''}`;
  if (env.GITHUB_STEP_SUMMARY) tools.append(env.GITHUB_STEP_SUMMARY, summary);
  if (env.CONVO_TESTER_ARTIFACT) {
    tools.write(env.CONVO_TESTER_ARTIFACT, results
      ? artifactJson(results, ctx, v)
      : JSON.stringify({ label: canary ? 'CANARY' : 'RUN', build: sha, run_url: ctx.runUrl, passed: false, error: runError }, null, 2));
  }

  // One GitHub issue per failing real run (S10); never for a canary run.
  if (!canary && !v.passed && /^[0-9a-f]{40}$/.test(sha)) {
    const failingCount = results ? v.failing.length : planned.filter(id => id !== CANARY_CHAT).length;
    const title = issueTitle(failingCount, sha);
    if (failingCount > 0 && ISSUE_TITLE_LINE.test(title) && env.GITHUB_OUTPUT) tools.append(env.GITHUB_OUTPUT, `issue_title=${title}\n`);
  }

  if (runError) lines.push(`Run error: ${runError}`);
  lines.push(v.passed ? 'Run passed.' : 'Run failed.');
  if (alertLine) lines.push(alertLine);
  return { exitCode: v.passed ? 0 : 1, lines };
}

async function main() {
  const { exitCode, lines } = await runTester(process.env, {
    verifyIdentity: verifyStagingIdentity,
    fetch: (url, init) => fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(30_000) }),
    alertFetch: fetch,
    payer: createCheckoutPayer(),
    write: (p, t) => writeFileSync(p, t),
    append: (p, t) => appendFileSync(p, t),
  });
  for (const l of lines) console.log(l);
  return exitCode;
}

if (process.argv[1] && /bot-convo-tester\/run\.ts$/.test(process.argv[1])) {
  main().then(code => { process.exitCode = code; }, () => { process.exitCode = 1; });
}
