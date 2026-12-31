/**
 * Shapes shared by the conversation tester's runner, matchers and report (#1665 r7).
 *
 * `CapturedReply` mirrors one row of the staging capture store (S5): what the bot tried to send to
 * a reserved number, caught before Meta. It keeps button and list-row IDs, which the existing
 * `conversation_log` does not, so chats can assert the postback contract exactly (S6).
 */
import type { QaShopKey } from '../qa-shops/shops';

export type ReplyType = 'text' | 'buttons' | 'list' | 'image' | 'document' | 'audio' | 'template' | 'other';

export interface CapturedReply {
  /** Order of capture for this recipient; increases across turns. */
  seq: number;
  type: ReplyType;
  /** Body text, text message text or media caption. */
  text?: string;
  header?: string;
  footer?: string;
  buttons?: Array<{ id: string; title: string }>;
  rows?: Array<{ id: string; title: string; description?: string }>;
  mediaUrl?: string;
}

/** One customer message: typed text, a reply-button tap or a list-row pick (F4). */
export type TurnInput =
  | { kind: 'text'; text: string }
  /**
   * `prefix`: the id is a fixed prefix of an id the bot generates per transaction (e.g.
   * `txupdates_no:<order id>`). The runner taps the newest offered button or row with that prefix,
   * and fails the step if none was offered.
   * `pattern`: the id is a regular expression for ids that differ between runs (e.g. an open time
   * slot `^\d{2}:\d{2}$`, which earlier runs' bookings may have taken); the runner taps the newest
   * offered id that matches it.
   */
  | { kind: 'button'; id: string; title?: string; prefix?: boolean; pattern?: boolean }
  /**
   * `seeded`: the id is a seeded QA-shop item (S15). The runner pages the current list with
   * "More" until the row appears, and reports "fixture missing" if it never does.
   */
  | { kind: 'row'; id: string; title?: string; seeded?: boolean; prefix?: boolean; pattern?: boolean };

/**
 * F10: pay the payment link the bot last sent, with the provider's published test card. Not a
 * customer message: the runner hands it to `RunnerDeps.pay` (Playwright on hosted checkout on
 * staging; the provider's signed webhook in the in-process harness) and then collects the bot's
 * replies as for any turn.
 */
export type PayInput = { kind: 'pay'; card: 'success' | 'decline' | 'expire' };
/*
 * `expire`: the payment link's checkout session expires unpaid (Stripe's signed
 * checkout.session.expired). Staging cannot make a real session expire mid-run, so a turn that
 * expires a link must be `inProcessOnly` (the runner fails closed otherwise).
 */

/** What one step of a chat does: a customer message, or paying the last link. */
export type StepInput = TurnInput | PayInput;

/** Loose text match (S6.3): a resolved copy string with `{placeholders}`, or key phrases. */
export type TextMatch = { template: string } | { phrases: string[] };

export interface Expectation {
  type?: ReplyType;
  /** Every id must be on the reply's buttons, exactly. */
  buttonIds?: string[];
  /** Every id must be on the reply's list rows, exactly (new row-ID matcher, S6). */
  rowIds?: string[];
  /** A button or row whose id starts with each prefix (ids the bot makes per transaction). */
  idPrefixes?: string[];
  /** None of these ids may be on the reply (e.g. an out-of-stock option). */
  absentIds?: string[];
  text?: TextMatch;
  /** The interactive message's header, exactly (e.g. the shop name on its list). */
  header?: string;
  /** F7: "Powered by Waaiio" present or absent, per the shop's tier. */
  poweredBy?: 'present' | 'absent';
  /** A short label for the report, e.g. "completion menu". */
  label?: string;
}

export interface Turn {
  send: StepInput;
  /** Matched in order against the replies to this turn; extra replies are allowed unless `only`. */
  expect: Expectation[];
  only?: boolean;
  /**
   * Tap only if the previous replies offered this button or row; otherwise skip the turn. For
   * screens that differ between a first and a returning visit (F13: staging numbers keep their
   * history), e.g. "browse_menu" on the returning-customer greeting.
   */
  ifOffered?: boolean;
  /** Phrases no reply to this turn may contain (e.g. a second "transfer received"), matched like `phrases`. */
  forbid?: string[];
  /**
   * Runs only in the in-process harness (`RunnerOptions.inProcess`). A staging run records the turn
   * as skipped ("in-process only") and goes on with the next turn.
   */
  inProcessOnly?: boolean;
}

/** Number groups (F13): chats sharing a customer number, in this order. */
export type ChatGroup = 'G1' | 'G2' | 'G3';

export interface ChatScript {
  /** c00 (canary) or c01–c20. */
  id: string;
  area: 'shopping' | 'appointment' | 'reservation' | 'payments' | 'language' | 'escape' | 'returning' | 'shared-number' | 'canary';
  shop: QaShopKey;
  title: string;
  group?: ChatGroup;
  /** Chat ids this chat depends on (same group, earlier in order). */
  after?: string[];
  turns: Turn[];
}

export type ChatResultKind = 'passed' | 'failed' | 'blocked' | 'fixture-missing';

export interface TurnTranscript {
  step: number;
  sent: StepInput;
  replies: CapturedReply[];
  /** Why this turn was not sent (an `inProcessOnly` turn in a staging run). */
  skipped?: string;
}

export interface ChatResult {
  id: string;
  area: ChatScript['area'];
  shop: QaShopKey;
  title: string;
  result: ChatResultKind;
  /** 1-based failing step, when one failed. */
  step?: number;
  /** What went wrong, in plain words: "no reply", "missing button id x", "blocked by c06". */
  reason?: string;
  expected?: string;
  transcript: TurnTranscript[];
}
