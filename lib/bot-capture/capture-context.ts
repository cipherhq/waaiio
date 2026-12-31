/**
 * #1665 r7 S5: the labels a captured send is stored with (Owner decision on #1700 F1: store
 * both). Request-scoped, so nothing has to be threaded through the send callers:
 *
 *  - run id: set from the inbound message id the tester signs and sends to the webhook
 *    (`wamid.convo-tester.<runId>.<random>`), for every send made while that message is
 *    handled. Numbers are reused across runs (F13), so the run id is what separates runs.
 *  - business id: set by `MetaCloudSender` around each provider call from the business the
 *    sender is bound to. On the shared number every QA shop has the same phone_number_id.
 *
 * Labels only: they are read by the capture switch and stored with a captured row. Nothing
 * else reads them, and they change no routing, billing or authority decision.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export interface CaptureLabels {
  runId: string | null;
  businessId: string | null;
}

/** Inbound message ids the tester signs start with this, then `<runId>.`. */
export const CONVO_TESTER_INBOUND_PREFIX = 'wamid.convo-tester.';

const RUN_ID = /^[A-Za-z0-9_-]{1,64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const labels = new AsyncLocalStorage<CaptureLabels>();

export function isCaptureRunId(value: unknown): value is string {
  return typeof value === 'string' && RUN_ID.test(value);
}

/** The run id carried in a tester's inbound message id, or null for any other id. */
export function runIdFromInboundMessageId(messageId: unknown): string | null {
  if (typeof messageId !== 'string' || !messageId.startsWith(CONVO_TESTER_INBOUND_PREFIX)) return null;
  const rest = messageId.slice(CONVO_TESTER_INBOUND_PREFIX.length);
  const dot = rest.indexOf('.');
  if (dot <= 0) return null;
  const runId = rest.slice(0, dot);
  return isCaptureRunId(runId) ? runId : null;
}

/** The inbound message id the tester sends for one turn of a run. */
export function inboundMessageIdForRun(runId: string, suffix: string): string {
  if (!isCaptureRunId(runId)) throw new Error('FAIL-CLOSED: run id must be 1-64 letters, digits, - or _');
  return `${CONVO_TESTER_INBOUND_PREFIX}${runId}.${suffix}`;
}

/** The labels in force for the current send (null where unknown). */
export function currentCaptureLabels(): CaptureLabels {
  const l = labels.getStore();
  return { runId: l?.runId ?? null, businessId: l?.businessId ?? null };
}

/** Runs `fn` with `businessId` (a uuid, else null) added to the labels in force; the run id is kept. */
export function withCaptureBusiness<T>(businessId: string | null | undefined, fn: () => T): T {
  const outer = currentCaptureLabels();
  return labels.run({ runId: outer.runId, businessId: businessId && UUID.test(businessId) ? businessId : null }, fn);
}

/** Runs `fn` with a run id (validated, else null) in force. For the in-process harness. */
export function withCaptureRun<T>(runId: string | null | undefined, fn: () => T): T {
  return labels.run({ runId: isCaptureRunId(runId) ? runId : null, businessId: null }, fn);
}

/**
 * Sets the run id for the rest of the current inbound message's handling (the webhook's
 * per-message loop calls this first for each message, so one message's run id never carries
 * to the next). The id comes from the signed request body, after the signature check.
 */
export function enterCaptureRunForInbound(messageId: unknown): void {
  labels.enterWith({ runId: runIdFromInboundMessageId(messageId), businessId: null });
}
