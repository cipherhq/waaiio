/**
 * Conversation tester runner (#1665 r7 F5, F13, F15, S15).
 *
 * - F15: chats run one after another in the given fixed order. A failing chat never stops the
 *   others. A chat whose prerequisite (`after`) did not pass is reported **blocked**, naming it.
 * - F13: every chat starts by sending "exit" and waiting for quiet, to clear a half-finished session.
 * - F5: after each turn the runner collects every reply to that customer until the bot goes quiet
 *   (no new reply for `settleMs`), within an overall per-turn timeout. No reply at all is a
 *   failure ("no reply"), never a skip.
 * - S15: a list-row pick marked `seeded` is looked up by id in the last list the bot sent; the
 *   runner taps "More" (LIST_PAGE_MORE) page by page until the row appears. If it never does, the
 *   chat is "fixture missing", reported apart from a bot failure.
 *
 * Sending and reading are injected, so the same runner drives the staging webhook + capture
 * read-back (later slices) and unit tests. Thrown errors become a generic "runner error": their
 * text is never copied into the report, which leaves GitHub.
 */
import { LIST_PAGE_MORE } from '../../lib/bot/flows/shared/list-pages';
import { describeExpectation, forbiddenPhrase, hasButtonId, hasRowId, matchTurn, offeredIdMatching } from './match';
import { phoneForChat } from './guards';
import type { CapturedReply, ChatResult, ChatScript, PayInput, StepInput, TurnInput, TurnTranscript } from './types';

export interface RunnerDeps {
  /** Delivers one customer message (signed webhook POST on staging). */
  send(phone: string, input: TurnInput): Promise<void>;
  /** Replies captured for this number with `seq` greater than `afterSeq`, in order. */
  read(phone: string, afterSeq: number): Promise<CapturedReply[]>;
  /**
   * F10: pays the newest payment link in `previous` (every reply of this chat so far, oldest first) with the provider's
   * test card. Absent where a run cannot pay: a pay step then fails the chat as a runner error.
   */
  pay?(phone: string, card: PayInput['card'], previous: CapturedReply[]): Promise<void>;
  now(): number;
  sleep(ms: number): Promise<void>;
}

export interface RunnerOptions {
  /** Quiet time that ends a turn once at least one reply arrived. */
  settleMs?: number;
  /** Most time a turn may take, replies or not. */
  turnTimeoutMs?: number;
  pollMs?: number;
  /** Most "More" taps while looking for a seeded row. */
  maxPages?: number;
  /** The in-process harness: runs `inProcessOnly` turns, which a staging run skips. */
  inProcess?: boolean;
}

const DEFAULTS: Required<RunnerOptions> = { settleMs: 4_000, turnTimeoutMs: 45_000, pollMs: 1_000, maxPages: 10, inProcess: false };

class RunnerError extends Error {}

/** Pages of earlier captures skipped before a chat starts (the read-back returns up to 200 per page). */
const MAX_HISTORY_PAGES = 100;

/** Per-number cursor so each turn reads only what came after the previous turn. */
class Conversation {
  private lastSeq = 0;
  constructor(readonly phone: string, private deps: RunnerDeps, private opts: Required<RunnerOptions>) {}

  /**
   * F13: the numbers are reused (by a group's earlier chat, and by every earlier run), so the
   * capture store already holds replies for this number. Moves the cursor past all of them before
   * the chat's first message, so no turn ever reads an earlier chat's replies as its own.
   */
  async skipHistory(): Promise<void> {
    for (let page = 0; page < MAX_HISTORY_PAGES; page++) {
      let rows: CapturedReply[];
      try {
        rows = await this.deps.read(this.phone, this.lastSeq);
      } catch {
        throw new RunnerError('could not read captured replies');
      }
      const top = rows.reduce((max, r) => Math.max(max, r.seq), this.lastSeq);
      if (top === this.lastSeq) return;
      this.lastSeq = top;
    }
    throw new RunnerError('too many earlier replies to skip for this number');
  }

  /** Sends one message and collects the replies until quiet or timeout (F5). */
  async exchange(input: StepInput, previous: CapturedReply[] = []): Promise<CapturedReply[]> {
    if (input.kind === 'pay') {
      if (!this.deps.pay) throw new RunnerError('this run cannot pay a payment link');
      try {
        await this.deps.pay(this.phone, input.card, previous);
      } catch {
        throw new RunnerError('could not pay the payment link');
      }
    } else {
      try {
        await this.deps.send(this.phone, input);
      } catch {
        throw new RunnerError('could not deliver the message to the webhook');
      }
    }
    const start = this.deps.now();
    let lastNew = start;
    const got: CapturedReply[] = [];
    while (true) {
      await this.deps.sleep(this.opts.pollMs);
      let fresh: CapturedReply[];
      try {
        fresh = await this.deps.read(this.phone, this.lastSeq);
      } catch {
        throw new RunnerError('could not read captured replies');
      }
      const now = this.deps.now();
      for (const r of fresh) {
        if (r.seq > this.lastSeq) { got.push(r); this.lastSeq = r.seq; lastNew = now; }
      }
      if (got.length > 0 && now - lastNew >= this.opts.settleMs) break;
      if (now - start >= this.opts.turnTimeoutMs) break;
    }
    return got;
  }
}

const lastList = (replies: CapturedReply[]) => [...replies].reverse().find(r => r.type === 'list');

/** Runs one chat; never throws. */
export async function runChat(chat: ChatScript, deps: RunnerDeps, options: RunnerOptions = {}): Promise<ChatResult> {
  const opts = { ...DEFAULTS, ...options };
  const base = { id: chat.id, area: chat.area, shop: chat.shop, title: chat.title };
  const transcript: TurnTranscript[] = [];
  let step = 0;
  try {
    const convo = new Conversation(phoneForChat(chat), deps, opts);
    await convo.skipHistory();
    // F13 reset: "exit" clears any half-finished session; its replies are not asserted.
    transcript.push({ step: 0, sent: { kind: 'text', text: 'exit' }, replies: await convo.exchange({ kind: 'text', text: 'exit' }) });

    let previous: CapturedReply[] = transcript[0].replies;
    for (const [i, turn] of chat.turns.entries()) {
      step = i + 1;
      let send = turn.send;
      if (send.kind === 'pay' && send.card === 'expire' && !turn.inProcessOnly) {
        throw new RunnerError('FAIL-CLOSED: expiring a payment link is in-process only');
      }
      if (turn.inProcessOnly && !opts.inProcess) {
        transcript.push({ step, sent: send, replies: [], skipped: 'in-process only' });
        continue;
      }
      if (turn.ifOffered) {
        if (send.kind !== 'button' && send.kind !== 'row') throw new RunnerError('FAIL-CLOSED: ifOffered applies to a button or row tap');
        const id = send.id;
        if (!previous.some(r => hasButtonId(r, id) || hasRowId(r, id))) continue;
      }
      if (send.kind === 'row' && send.seeded) {
        let list = lastList(previous);
        let pages = 0;
        while (list && !hasRowId(list, send.id) && hasRowId(list, LIST_PAGE_MORE) && pages < opts.maxPages) {
          const more: TurnInput = { kind: 'row', id: LIST_PAGE_MORE };
          previous = await convo.exchange(more);
          transcript.push({ step, sent: more, replies: previous });
          list = lastList(previous);
          pages++;
        }
        if (!list || !hasRowId(list, send.id)) {
          return { ...base, result: 'fixture-missing', step, reason: `seeded item ${send.id} is not offered`, transcript };
        }
      }
      if ((send.kind === 'button' || send.kind === 'row') && (send.prefix || send.pattern)) {
        const wanted = send.id;
        const re = send.pattern ? new RegExp(wanted) : null;
        // Newest first across the whole chat so far, so an earlier screen's button can be tapped again (c13).
        const seen = transcript.flatMap(t => t.replies);
        const id = offeredIdMatching(seen, re ? candidate => re.test(candidate) : candidate => candidate.startsWith(wanted));
        const what = re ? `matching ${wanted}` : `starting ${wanted}`;
        if (!id) return { ...base, result: 'failed', step, reason: `no button or row ${what} was offered`, expected: `an id ${what}`, transcript };
        send = { ...send, id, prefix: false, pattern: false };
      }
      // A pay step gets every reply so far: its link may be a few turns back (c12 expires the link
      // after a "still verifying" turn). Other steps ignore it.
      const replies = await convo.exchange(send, send.kind === 'pay' ? [...transcript.flatMap(t => t.replies)] : previous);
      transcript.push({ step, sent: send, replies });
      const m = matchTurn(replies, turn.expect, turn.only);
      if (!m.ok) {
        const e = turn.expect[m.failedAt ?? 0];
        return { ...base, result: 'failed', step, reason: m.reason, expected: e ? describeExpectation(e) : 'no further replies', transcript };
      }
      const banned = turn.forbid ? forbiddenPhrase(replies, turn.forbid) : null;
      if (banned) return { ...base, result: 'failed', step, reason: `reply contains "${banned}"`, expected: `no reply containing "${banned}"`, transcript };
      previous = replies;
    }
    return { ...base, result: 'passed', transcript };
  } catch (err) {
    const reason = err instanceof RunnerError ? `runner error: ${err.message}` : 'runner error';
    return { ...base, result: 'failed', step, reason, transcript };
  }
}

/** Runs every chat in order (F15). Returns one result per chat, in the same order. */
export async function runChats(chats: ChatScript[], deps: RunnerDeps, options: RunnerOptions = {}): Promise<ChatResult[]> {
  const ids = new Set<string>();
  for (const c of chats) {
    if (ids.has(c.id)) throw new Error(`FAIL-CLOSED: duplicate chat id ${c.id}`);
    for (const dep of c.after ?? []) {
      if (!ids.has(dep)) throw new Error(`FAIL-CLOSED: ${c.id} depends on ${dep}, which does not run before it`);
    }
    ids.add(c.id);
  }
  const results: ChatResult[] = [];
  const byId = new Map<string, ChatResult>();
  for (const chat of chats) {
    const blocker = (chat.after ?? []).find(dep => byId.get(dep)?.result !== 'passed');
    const result: ChatResult = blocker
      ? { id: chat.id, area: chat.area, shop: chat.shop, title: chat.title, result: 'blocked', reason: `blocked by ${blocker}`, transcript: [] }
      : await runChat(chat, deps, options);
    results.push(result);
    byId.set(chat.id, result);
  }
  return results;
}

/** F15: the run fails if any chat failed, was blocked or lost its fixture. */
export const runPassed = (results: ChatResult[]) => results.length > 0 && results.every(r => r.result === 'passed');
