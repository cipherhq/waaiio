// #1665 r7 F5, F13, F15 and S15: settle/timeout, "no reply" is a failure, fixed order, one failing
// chat does not stop the others, blocked dependants, "exit" reset, seeded items found by id across
// list pages (padded catalog with "Robot …" items), and "fixture missing".
import { describe, expect, it } from 'vitest';
import { runChat, runChats, runPassed, type RunnerDeps } from '../runner';
import { phoneForChat } from '../guards';
import { LIST_PAGE_MORE } from '../../../lib/bot/flows/shared/list-pages';
import type { CapturedReply, ChatScript, TurnInput } from '../types';

type Reply = Omit<CapturedReply, 'seq'>;
/** A scripted fake bot: for each input, which replies arrive and after how many ms. */
type Script = (phone: string, input: TurnInput) => Array<{ after: number; reply: Reply }>;

function fakeStaging(script: Script) {
  let now = 0;
  let seq = 0;
  const store: Array<{ phone: string; at: number; reply: CapturedReply }> = [];
  const sent: Array<{ phone: string; input: TurnInput }> = [];
  const deps: RunnerDeps = {
    async send(phone, input) {
      sent.push({ phone, input });
      for (const { after, reply } of script(phone, input)) store.push({ phone, at: now + after, reply: { ...reply, seq: ++seq } });
    },
    async read(phone, afterSeq) {
      return store.filter(s => s.phone === phone && s.at <= now && s.reply.seq > afterSeq).map(s => s.reply);
    },
    now: () => now,
    async sleep(ms) { now += ms; },
  };
  return { deps, sent, elapsed: () => now };
}

const goodbye: Reply = { type: 'text', text: 'Goodbye!' };
const menu: Reply = { type: 'buttons', text: 'Welcome', buttons: [{ id: 'btn_shop', title: 'Shop' }] };

const echoBot: Script = (_p, input) => {
  if (input.kind === 'text' && input.text === 'exit') return [{ after: 500, reply: goodbye }];
  if (input.kind === 'text' && input.text === 'Hi') return [{ after: 800, reply: menu }];
  return [];
};

const chat = (id: string, turns: ChatScript['turns'], extra: Partial<ChatScript> = {}): ChatScript =>
  ({ id, area: 'shopping', shop: 'boutique', title: `chat ${id}`, turns, ...extra });

const hiTurn = { send: { kind: 'text' as const, text: 'Hi' }, expect: [{ buttonIds: ['btn_shop'] }] };
const OPTS = { settleMs: 2_000, turnTimeoutMs: 20_000, pollMs: 500 };

describe('runner (F5, F13)', () => {
  it('starts with "exit", collects replies until quiet and passes', async () => {
    const s = fakeStaging(echoBot);
    const r = await runChat(chat('c01', [hiTurn]), s.deps, OPTS);
    expect(r.result).toBe('passed');
    expect(s.sent[0]).toEqual({ phone: phoneForChat({ id: 'c01' }), input: { kind: 'text', text: 'exit' } });
    expect(r.transcript.map(t => t.step)).toEqual([0, 1]);
    expect(r.transcript[1].replies.map(x => x.text)).toEqual(['Welcome']);
  });

  it('waits for late replies inside the settle window and keeps them all', async () => {
    const s = fakeStaging((p, input) => input.kind === 'text' && input.text === 'Hi'
      ? [{ after: 300, reply: { type: 'text', text: 'one' } }, { after: 1_800, reply: menu }]
      : echoBot(p, input));
    const r = await runChat(chat('c01', [hiTurn]), s.deps, OPTS);
    expect(r.result).toBe('passed');
    expect(r.transcript[1].replies).toHaveLength(2);
  });

  it('no reply within the turn timeout is a failure "no reply", not a skip', async () => {
    const s = fakeStaging((p, input) => (input.kind === 'text' && input.text === 'Hi' ? [] : echoBot(p, input)));
    const r = await runChat(chat('c01', [hiTurn]), s.deps, OPTS);
    expect(r).toMatchObject({ result: 'failed', step: 1, reason: 'no reply' });
    expect(s.elapsed()).toBeGreaterThanOrEqual(OPTS.turnTimeoutMs);
  });

  it('a wrong button id fails at the right step with the expectation and what came back', async () => {
    const s = fakeStaging(echoBot);
    const r = await runChat(chat('c00', [{ send: { kind: 'text', text: 'Hi' }, expect: [{ buttonIds: ['btn_wrong'] }] }]), s.deps, OPTS);
    expect(r).toMatchObject({ result: 'failed', step: 1, reason: 'missing button id btn_wrong' });
    expect(r.expected).toContain('btn_wrong');
  });

  it('a delivery or read error is a generic runner error, never its message text', async () => {
    const s = fakeStaging(echoBot);
    s.deps.read = async () => { throw new Error('token=secret-value'); };
    const r = await runChat(chat('c01', [hiTurn]), s.deps, OPTS);
    expect(r.result).toBe('failed');
    expect(r.reason).toBe('runner error: could not read captured replies');
    expect(JSON.stringify(r)).not.toContain('secret-value');
  });
});

describe('order, failures and groups (F15)', () => {
  it('runs every chat in order; one failure does not stop the others', async () => {
    const s = fakeStaging(echoBot);
    const bad = chat('c02', [{ send: { kind: 'text', text: 'Hi' }, expect: [{ buttonIds: ['nope'] }] }]);
    const results = await runChats([chat('c01', [hiTurn]), bad, chat('c03', [hiTurn])], s.deps, OPTS);
    expect(results.map(r => [r.id, r.result])).toEqual([['c01', 'passed'], ['c02', 'failed'], ['c03', 'passed']]);
    expect(runPassed(results)).toBe(false);
  });

  it('a dependant whose prerequisite failed is blocked, naming it, and sends nothing', async () => {
    const s = fakeStaging(echoBot);
    const c06 = chat('c06', [{ send: { kind: 'text', text: 'Hi' }, expect: [{ buttonIds: ['nope'] }] }], { group: 'G2' });
    const c07 = chat('c07', [hiTurn], { group: 'G2', after: ['c06'] });
    const results = await runChats([c06, c07], s.deps, OPTS);
    expect(results[1]).toMatchObject({ id: 'c07', result: 'blocked', reason: 'blocked by c06' });
    expect(s.sent.filter(x => x.phone === phoneForChat({ id: 'c07', group: 'G2' }))).toHaveLength(2); // c06's exit + Hi only
  });

  it('a dependant of a passing prerequisite runs on the same number', async () => {
    const s = fakeStaging(echoBot);
    const results = await runChats([chat('c05', [hiTurn], { group: 'G1' }), chat('c19', [hiTurn], { group: 'G1', after: ['c05'] })], s.deps, OPTS);
    expect(results.map(r => r.result)).toEqual(['passed', 'passed']);
    expect(new Set(s.sent.map(x => x.phone)).size).toBe(1);
    expect(runPassed(results)).toBe(true);
  });

  it('refuses an order where a dependant runs before its prerequisite, or duplicate ids', async () => {
    const s = fakeStaging(echoBot);
    await expect(runChats([chat('c19', [hiTurn], { group: 'G1', after: ['c05'] }), chat('c05', [hiTurn], { group: 'G1' })], s.deps, OPTS)).rejects.toThrow(/does not run before/);
    await expect(runChats([chat('c01', [hiTurn]), chat('c01', [hiTurn])], s.deps, OPTS)).rejects.toThrow(/duplicate/);
  });

  it('an empty run never passes', () => {
    expect(runPassed([])).toBe(false);
  });
});

describe('seeded items by id (S15)', () => {
  // A catalog padded with "Robot …" items (#1666) past 10 rows: the seeded item is on page 3.
  const robotRows = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ id: `robot_${from + i}`, title: `Robot item ${from + i}` }));
  const pages: Reply[] = [
    { type: 'list', text: 'Menu', rows: [...robotRows(0, 9), { id: LIST_PAGE_MORE, title: 'More' }] },
    { type: 'list', text: 'Menu', rows: [...robotRows(9, 8), { id: LIST_PAGE_MORE, title: 'More' }] },
    { type: 'list', text: 'Menu', rows: [...robotRows(17, 3), { id: 'prod_seeded_jollof', title: 'Jollof' }] },
  ];
  const catalogBot = (seededPresent: boolean): Script => {
    let page = 0;
    return (p, input) => {
      if (input.kind === 'text' && input.text === 'Hi') { page = 0; return [{ after: 400, reply: seededPresent ? pages[0] : { ...pages[0], rows: robotRows(0, 9) } }]; }
      if (input.kind === 'row' && input.id === LIST_PAGE_MORE) { page++; return [{ after: 400, reply: pages[page] }]; }
      if (input.kind === 'row' && input.id === 'prod_seeded_jollof') return [{ after: 400, reply: { type: 'buttons', text: 'Added', buttons: [{ id: 'btn_checkout', title: 'Checkout' }] } }];
      return echoBot(p, input);
    };
  };
  const script = chat('c02', [
    { send: { kind: 'text', text: 'Hi' }, expect: [{ type: 'list' }] },
    { send: { kind: 'row', id: 'prod_seeded_jollof', seeded: true }, expect: [{ buttonIds: ['btn_checkout'] }] },
  ], { shop: 'kitchen' });

  it('pages with "More" until the seeded row appears, then picks it by id', async () => {
    const s = fakeStaging(catalogBot(true));
    const r = await runChat(script, s.deps, OPTS);
    expect(r.result).toBe('passed');
    expect(s.sent.filter(x => x.input.kind === 'row' && x.input.id === LIST_PAGE_MORE)).toHaveLength(2);
    expect(s.sent.some(x => x.input.kind === 'row' && x.input.id.startsWith('robot_'))).toBe(false);
  });

  it('a seeded item that is not offered is "fixture missing", not a bot failure', async () => {
    const s = fakeStaging(catalogBot(false));
    const r = await runChat(script, s.deps, OPTS);
    expect(r).toMatchObject({ result: 'fixture-missing', step: 2, reason: 'seeded item prod_seeded_jollof is not offered' });
  });
});

describe('slice 4 step kinds (F6–F11, F13)', () => {
  const button = (id: string): Reply => ({ type: 'buttons', text: 'Pick', buttons: [{ id, title: id }] });

  it('skips the number\'s earlier replies, so a grouped chat never reads its predecessor\'s as its own', async () => {
    const s = fakeStaging(echoBot);
    // An earlier chat on the same number left replies behind, including a menu that would satisfy hiTurn.
    await s.deps.send(phoneForChat(chat('c05', [], { group: 'G1' })), { kind: 'text', text: 'Hi' });
    await s.deps.sleep(1_000);
    const quiet = fakeStaging(() => []);
    // Same stored history, but the bot no longer answers "Hi": only a stale read could pass.
    const deps: RunnerDeps = { ...s.deps, send: quiet.deps.send };
    const r = await runChat(chat('c19', [hiTurn], { group: 'G1' }), deps, OPTS);
    expect(r).toMatchObject({ result: 'failed', step: 1, reason: 'no reply' });
  });

  it('ifOffered taps only when the previous replies offered the id, and skips the turn otherwise', async () => {
    const bot = (offer: boolean): Script => (p, input) => {
      if (input.kind === 'text' && input.text === 'Hi') return [{ after: 300, reply: offer ? button('browse_menu') : menu }];
      if (input.kind === 'button' && input.id === 'browse_menu') return [{ after: 300, reply: menu }];
      return echoBot(p, input);
    };
    const script = chat('c01', [
      { send: { kind: 'text', text: 'Hi' }, expect: [] },
      { send: { kind: 'button', id: 'browse_menu' }, expect: [], ifOffered: true },
      { send: { kind: 'button', id: 'btn_shop' }, expect: [] },
    ]);
    for (const offer of [true, false]) {
      const s = fakeStaging(bot(offer));
      expect((await runChat(script, s.deps, OPTS)).result).toBe('passed');
      expect(s.sent.some(x => x.input.kind === 'button' && x.input.id === 'browse_menu')).toBe(offer);
    }
  });

  it('ifOffered on a text step fails closed', async () => {
    const r = await runChat(chat('c01', [{ send: { kind: 'text', text: 'Hi' }, expect: [], ifOffered: true }]), fakeStaging(echoBot).deps, OPTS);
    expect(r).toMatchObject({ result: 'failed', reason: 'runner error: FAIL-CLOSED: ifOffered applies to a button or row tap' });
  });

  it('prefix and pattern taps send the offered id; nothing offered fails the step', async () => {
    const bot: Script = (p, input) => {
      if (input.kind === 'text' && input.text === 'Hi') return [{ after: 300, reply: { type: 'list', text: 'Times', rows: [{ id: 'change_date', title: 'Change' }, { id: '14:30', title: '2:30' }] } }];
      if (input.kind === 'row' && input.id === '14:30') return [{ after: 300, reply: button('date_2027-01-02') }];
      if (input.kind === 'button' && input.id === 'date_2027-01-02') return [{ after: 300, reply: menu }];
      return echoBot(p, input);
    };
    const s = fakeStaging(bot);
    const ok = await runChat(chat('c08', [
      { send: { kind: 'text', text: 'Hi' }, expect: [] },
      { send: { kind: 'row', id: '^\\d{2}:\\d{2}$', pattern: true }, expect: [] },
      { send: { kind: 'button', id: 'date_', prefix: true }, expect: [{ buttonIds: ['btn_shop'] }] },
    ]), s.deps, OPTS);
    expect(ok.result).toBe('passed');
    expect(s.sent.map(x => (x.input.kind === 'text' ? x.input.text : x.input.id))).toEqual(['exit', 'Hi', '14:30', 'date_2027-01-02']);

    const miss = await runChat(chat('c08', [
      { send: { kind: 'text', text: 'Hi' }, expect: [] },
      { send: { kind: 'button', id: 'txupdates_no:', prefix: true }, expect: [] },
    ]), fakeStaging(bot).deps, OPTS);
    expect(miss).toMatchObject({ result: 'failed', step: 2, reason: 'no button or row starting txupdates_no: was offered' });
  });

  it('forbid fails a turn whose replies contain the phrase, whatever else matched', async () => {
    const r = await runChat(chat('c02', [{ send: { kind: 'text', text: 'Hi' }, expect: [], forbid: ['welcome'] }]), fakeStaging(echoBot).deps, OPTS);
    expect(r).toMatchObject({ result: 'failed', step: 1, reason: 'reply contains "welcome"' });
    const ok = await runChat(chat('c02', [{ send: { kind: 'text', text: 'Hi' }, expect: [], forbid: ['transfer reference received'] }]), fakeStaging(echoBot).deps, OPTS);
    expect(ok.result).toBe('passed');
  });

  it('a pay step gets every reply so far (its link may be turns back), then collects what follows; no pay dep is a runner error', async () => {
    const link: Reply = { type: 'text', text: 'Pay here https://checkout.example.test/pay/1' };
    const bot: Script = (p, input) => (input.kind === 'text' && input.text === 'Hi' ? [{ after: 300, reply: link }] : echoBot(p, input));
    const s = fakeStaging(bot);
    const paid: Array<{ card: string; previous: string[] }> = [];
    const deps: RunnerDeps = { ...s.deps, async pay(_phone, card, previous) {
      paid.push({ card, previous: previous.map(r => r.text ?? '') });
      await s.deps.send(_phone, { kind: 'text', text: 'Hi' }); // stands in for the webhook's reply
    } };
    const script = chat('c01', [
      { send: { kind: 'text', text: 'Hi' }, expect: [] },
      { send: { kind: 'pay', card: 'success' }, expect: [{ text: { phrases: ['pay here'] } }] },
    ]);
    expect((await runChat(script, deps, OPTS)).result).toBe('passed');
    expect(paid).toEqual([{ card: 'success', previous: [goodbye.text, link.text] }]);
    expect(await runChat(script, fakeStaging(bot).deps, OPTS)).toMatchObject({ result: 'failed', reason: 'runner error: this run cannot pay a payment link' });
  });

  it('an inProcessOnly turn is recorded as skipped on staging and run in process; expiring outside one fails closed', async () => {
    const turns = [hiTurn, { send: { kind: 'text' as const, text: 'Hi' }, expect: [{ buttonIds: ['btn_shop'] }], inProcessOnly: true }];
    const staging = fakeStaging(echoBot);
    const r = await runChat(chat('c02', turns), staging.deps, OPTS);
    expect(r.result).toBe('passed');
    expect(r.transcript.at(-1)).toMatchObject({ step: 2, replies: [], skipped: 'in-process only' });
    expect(staging.sent.filter(x => x.input.kind === 'text' && x.input.text === 'Hi')).toHaveLength(1);
    const local = fakeStaging(echoBot);
    expect((await runChat(chat('c02', turns), local.deps, { ...OPTS, inProcess: true })).result).toBe('passed');
    expect(local.sent.filter(x => x.input.kind === 'text' && x.input.text === 'Hi')).toHaveLength(2);
    const bad = await runChat(chat('c02', [{ send: { kind: 'pay', card: 'expire' }, expect: [] }]), fakeStaging(echoBot).deps, { ...OPTS, inProcess: true });
    expect(bad).toMatchObject({ result: 'failed', reason: 'runner error: FAIL-CLOSED: expiring a payment link is in-process only' });
  });
});
