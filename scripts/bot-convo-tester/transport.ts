/**
 * The runner's send and read over HTTP (#1665 r7 S1, S5): one signed webhook POST per customer
 * message, and the token-protected capture read-back for the replies.
 *
 * `fetch` is injected. The staging workflow (a later slice) passes the real one with the staging
 * origin; the in-process harness (lib/bot/__tests__/convo-tester-chats-db.test.ts) passes one that
 * calls the same two route handlers directly. Either way the bytes, signature and read-back contract
 * are the same.
 *
 * Nothing here logs or returns the signing key or the read token, and an HTTP failure becomes an
 * error without the response body (the runner turns it into a generic "runner error").
 */
import { buildSignedRequest } from './payload';
import type { CapturedReply, ReplyType, TurnInput } from './types';
import type { RunnerDeps } from './runner';

export type FetchLike = (url: string, init: { method: 'POST'; headers: Record<string, string>; body: string }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface HttpDepsOptions {
  fetch: FetchLike;
  /** The app origin, e.g. https://staging.waaiio.com. */
  origin: string;
  /** Meta app secret of the staging app (S18); signs every webhook body. */
  signingKey: string;
  /** The convo-tester capture read token (S5). */
  readToken: string;
  /** The staging shared number's Meta phone_number_id. */
  phoneNumberId: string;
  /** This run's id (S5): labels the captures of this run. */
  runId?: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** One row of the read-back (M720 read_bot_captures), as the endpoint returns it. */
export interface ReadBackRow {
  id: number;
  message_type: string;
  text: string | null;
  header: string | null;
  footer: string | null;
  buttons: Array<{ id: string; title: string }> | null;
  rows: Array<{ id: string; title: string; description?: string }> | null;
  media_url: string | null;
}

const REPLY_TYPES: readonly ReplyType[] = ['text', 'buttons', 'list', 'image', 'document', 'audio', 'template', 'other'];

/** A read-back row in the runner's reply shape: `seq` is the store's increasing id. */
export function toCapturedReply(row: ReadBackRow): CapturedReply {
  const type = (REPLY_TYPES as readonly string[]).includes(row.message_type) ? row.message_type as ReplyType : 'other';
  return {
    seq: Number(row.id),
    type,
    ...(row.text != null ? { text: row.text } : {}),
    ...(row.header != null ? { header: row.header } : {}),
    ...(row.footer != null ? { footer: row.footer } : {}),
    ...(row.buttons ? { buttons: row.buttons } : {}),
    ...(row.rows ? { rows: row.rows } : {}),
    ...(row.media_url != null ? { mediaUrl: row.media_url } : {}),
  };
}

export function createHttpDeps(o: HttpDepsOptions): RunnerDeps {
  const origin = o.origin.replace(/\/+$/, '');
  return {
    async send(phone: string, input: TurnInput) {
      const req = buildSignedRequest(input, { from: phone, phoneNumberId: o.phoneNumberId, runId: o.runId }, o.signingKey);
      const res = await o.fetch(`${origin}/api/webhook/meta-cloud`, { method: 'POST', headers: { ...req.headers }, body: req.body });
      if (!res.ok) throw new Error(`webhook answered ${res.status}`);
    },
    async read(phone: string, afterSeq: number) {
      const res = await o.fetch(`${origin}/api/internal/bot-captures`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${o.readToken}` },
        body: JSON.stringify({ phone, after_id: afterSeq }),
      });
      if (!res.ok) throw new Error(`read-back answered ${res.status}`);
      const out = await res.json() as { captures?: ReadBackRow[] };
      return (out.captures ?? []).map(toCapturedReply);
    },
    now: o.now ?? (() => Date.now()),
    sleep: o.sleep ?? (ms => new Promise(r => setTimeout(r, ms))),
  };
}
