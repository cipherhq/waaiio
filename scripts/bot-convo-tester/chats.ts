/**
 * The conversation tester's chat set (#1665 r7 F6–F11, B2, S6, S15).
 *
 * Twenty chats in the fixed run order (F15). Every chat starts with the runner's "exit" reset (F13),
 * enters its QA shop by bot code and, because staging numbers keep their history, taps
 * "browse_menu" only when the returning-customer greeting offers it (`ifOffered`).
 *
 * Assertions follow S6: button and list-row IDs exactly, wording loosely (key phrases, or a copy
 * string resolved with `getFlowCopy` for the language checks of F9). Seeded catalog items, services,
 * zones and seating are picked by their fixed seed id (S15); ids the bot makes per transaction
 * (order follow-ups, bookings, dates) by prefix, and open time slots by pattern, because earlier
 * runs' bookings take slots.
 *
 * F7: every chat that completes a transaction checks the completion menu (buttons, never a bare
 * text dead-end) and the "Powered by Waaiio" footer, present or absent as
 * `getPoweredByInteractiveFooter(tier)` says for the shop's seeded plan.
 */
import { getFlowCopy } from '../../lib/bot/flows/flow-localization';
import { getPoweredByInteractiveFooter } from '../../lib/whitelabel';
import { buildSeedPlan, KIND, qaId, SHOP_NO } from '../qa-shops/seed';
import { QA_SHOPS, type QaShopKey } from '../qa-shops/shops';
import type { ChatScript, Expectation, PayInput, StepInput, Turn } from './types';

// ── Seeded ids (S15) ──
const id = (kind: keyof typeof KIND, shop: QaShopKey, n: number) => qaId(KIND[kind], SHOP_NO[shop], n);
const TEE = id('product', 'boutique', 1);
const TEE_S = id('variant', 'boutique', 1);
const TEE_M = id('variant', 'boutique', 2);
const TEE_L = id('variant', 'boutique', 3); // stock 0 (S8)
const BOUTIQUE_ZONE = id('zone', 'boutique', 1);
const BOUTIQUE_PAYMENT = id('service', 'boutique', 1);
const CHAPMAN = id('product', 'kitchen', 2);
const KITCHEN_PICKUP = id('zone', 'kitchen', 1);
const DEPOSIT_CUT = id('service', 'salon', 1);
const QUICK_TRIM = id('service', 'salon', 2);
const TABLE_FOR_2 = id('seating', 'lounge', 1);
const BOOTH_FOR_6 = id('seating', 'lounge', 2);

/** An open HH:MM slot: never a fixed time, since earlier runs' bookings stay on staging. */
const TIME_SLOT = '^\\d{2}:\\d{2}$';

// ── F7 ──
const TIER = Object.fromEntries(buildSeedPlan().map(p => [p.shop.key, p.tier])) as Record<QaShopKey, string>;
/** F7: whether the shop's plan shows "Powered by Waaiio" on its interactive messages. */
export const poweredByFor = (shop: QaShopKey): 'present' | 'absent' =>
  getPoweredByInteractiveFooter(TIER[shop]) ? 'present' : 'absent';

// ── Step and expectation helpers ──
const text = (t: string): StepInput => ({ kind: 'text', text: t });
const tap = (buttonId: string): StepInput => ({ kind: 'button', id: buttonId });
const pick = (rowId: string, seeded = false): StepInput => ({ kind: 'row', id: rowId, ...(seeded ? { seeded } : {}) });
const tapPrefix = (prefix: string): StepInput => ({ kind: 'button', id: prefix, prefix: true });
const pickPrefix = (prefix: string): StepInput => ({ kind: 'row', id: prefix, prefix: true });
const pickSlot = (): StepInput => ({ kind: 'row', id: TIME_SLOT, pattern: true });
const pay = (card: PayInput['card']): StepInput => ({ kind: 'pay', card });
const phrases = (...p: string[]) => ({ phrases: p });
const turn = (send: StepInput, ...expect: Expectation[]): Turn => ({ send, expect });

const CAP: Record<QaShopKey, string> = { kitchen: 'cap_ordering', salon: 'cap_scheduling', boutique: 'cap_ordering', lounge: 'cap_table_reservation' };
const CODE: Record<QaShopKey, string> = { kitchen: 'QA-KITCHEN', salon: 'QA-SALON', boutique: 'QA-BOUTIQUE', lounge: 'QA-LOUNGE' };

/** Enter the shop by bot code (first-time or returning greeting, F13), then its main menu. */
const enter = (shop: QaShopKey): Turn[] => [
  turn(text(CODE[shop]), { label: `${QA_SHOPS[shop].name} greeting` }),
  { send: tap('browse_menu'), expect: [], ifOffered: true },
];
/** The shop's main menu list: its capability row is offered. */
const mainMenu = (shop: QaShopKey, label = 'main menu'): Expectation => ({ label, type: 'list', rowIds: [CAP[shop]] });

/** F7 completion: the updates opt-in, then (after "No") the next-steps menu, both with the footer. */
const optIn = (shop: QaShopKey): Expectation => ({
  label: 'updates opt-in', type: 'buttons', idPrefixes: ['txupdates_yes:', 'txupdates_no:'], poweredBy: poweredByFor(shop),
});
const completionMenu = (shop: QaShopKey, history: 'my orders' | 'my bookings' | 'history'): Turn =>
  turn(tapPrefix('txupdates_no:'), {
    label: 'completion menu', type: 'buttons', buttonIds: [history, `menu:${QA_SHOPS[shop].id}`, 'directory'],
    text: { template: getFlowCopy('en', 'menu.what_next') }, poweredBy: poweredByFor(shop),
  });

const payLink = (host: 'stripe' | 'paystack', extra: Partial<Expectation> = {}): Expectation => ({
  label: `${host} payment link`, idPrefixes: ['i_paid_ref:'],
  text: phrases(host === 'stripe' ? 'checkout.stripe.com/c/pay/cs_test_' : 'checkout.paystack.com'), ...extra,
});

/** Boutique: tee in size M, one, to checkout with delivery, up to the order summary. */
const boutiqueToSummary = (): Turn[] => [
  turn(pick(CAP.boutique), { label: 'catalog', type: 'list', rowIds: [TEE] }),
  turn(pick(TEE, true), { label: 'sizes', type: 'list', rowIds: [TEE_S, TEE_M] }),
  turn(pick(TEE_M, true), { label: 'quantity', type: 'buttons', buttonIds: ['1'] }),
  turn(tap('1'), { label: 'added', text: phrases('QA T-Shirt (M) x1 added') }, { label: 'cart', type: 'list', rowIds: ['checkout'] }),
  turn(pick('checkout'), { label: 'delivery zones', type: 'list', rowIds: [BOUTIQUE_ZONE] }),
  turn(pick(BOUTIQUE_ZONE, true), { label: 'address prompt', text: phrases('delivery address') }),
  turn(text('1 QA Test Street, Austin'), { label: 'address check', type: 'buttons', buttonIds: ['yes', 'change'] }),
  turn(tap('yes'), { label: 'name prompt', text: phrases('full name') }),
  turn(text('QA Customer'), { label: 'email prompt', type: 'buttons', buttonIds: ['skip_email'] }),
  turn(tap('skip_email'), { label: 'order summary', type: 'buttons', buttonIds: ['confirm_order', 'add_more_items', 'edit_order'], text: phrases('order summary', 'total') }),
];

/** Kitchen: one QA Chapman for pickup, up to the order summary. */
const kitchenToSummary = (): Turn[] => [
  turn(pick(CAP.kitchen), { label: 'catalog', type: 'list', rowIds: [CHAPMAN] }),
  turn(pick(CHAPMAN, true), { label: 'cart', type: 'list', rowIds: ['checkout'] }),
  turn(pick('checkout'), { label: 'zones', type: 'list', rowIds: [KITCHEN_PICKUP] }),
  turn(pick(KITCHEN_PICKUP, true), { label: 'name prompt', text: phrases('full name') }),
  turn(text('QA Customer'), { label: 'email prompt', type: 'buttons', buttonIds: ['skip_email'] }),
  turn(tap('skip_email'), { label: 'order summary', type: 'buttons', buttonIds: ['confirm_order', 'add_more_items', 'edit_order'] }),
];

/** Salon: a service, the later offered date, an open slot, confirm, name, skip email. */
const salonBooking = (service: string): Turn[] => [
  turn(pick(CAP.salon), { label: 'services', type: 'list', rowIds: [DEPOSIT_CUT, QUICK_TRIM] }),
  turn(pick(service, true), { label: 'dates', type: 'buttons', idPrefixes: ['date_'] }),
  turn(tapPrefix('date_'), { label: 'times', type: 'list', text: phrases('pick a time') }),
  turn(pickSlot(), { label: 'summary', type: 'buttons', buttonIds: ['confirm', 'go_back'], text: phrases('appointment summary') }),
  turn(tap('confirm'), { label: 'name prompt', text: phrases('full name') }),
  turn(text('QA Customer'), { label: 'email prompt', type: 'buttons', buttonIds: ['skip_email'] }),
];

/** Lounge: a seating, the later offered date, an open slot, party size. */
const loungeToGuests = (seating: string): Turn[] => [
  turn(pick(CAP.lounge), { label: 'seating', type: 'list', rowIds: [TABLE_FOR_2, BOOTH_FOR_6] }),
  turn(pick(seating, true), { label: 'dates', type: 'buttons', idPrefixes: ['date_'] }),
  turn(tapPrefix('date_'), { label: 'times', type: 'list', text: phrases('pick a time') }),
  turn(pickSlot(), { label: 'guests', type: 'buttons', text: phrases('how many guests') }),
];
const loungeConfirm = (guests: string): Turn[] => [
  turn(tap(guests), { label: 'guest names', type: 'buttons', buttonIds: ['skip'] }),
  turn(tap('skip'), { label: 'reservation summary', type: 'buttons', buttonIds: ['confirm', 'go_back'], text: phrases('reservation summary') }),
  turn(tap('confirm'), { label: 'name prompt', text: phrases('full name') }),
  turn(text('QA Customer'), { label: 'email prompt', type: 'buttons', buttonIds: ['skip_email'] }),
  turn(tap('skip_email'), { label: 'booking confirmed', text: phrases('booking confirmed') }, optIn('lounge')),
  completionMenu('lounge', 'my bookings'),
];

/** F9: switch language with the picker; the menu then speaks it (copy key) with its IDs intact. */
const switchLanguage = (shop: QaShopKey, lang: string, menuIds: string[]): Turn[] => [
  turn(pick('change_language'), { label: 'language picker', type: 'list', rowIds: [`lang_pick_${lang}`] }),
  turn(pick(`lang_pick_${lang}`), {
    label: `${lang} menu`, text: { template: getFlowCopy(lang, 'menu.what_to_do') }, idPrefixes: menuIds,
  }),
];

export const CHATS: readonly ChatScript[] = Object.freeze([
  {
    id: 'c01', area: 'shopping', shop: 'boutique', title: 'Boutique: size, cart, delivery, Stripe test card, confirmed, menu',
    turns: [
      ...enter('boutique'),
      ...boutiqueToSummary(),
      turn(tap('confirm_order'), payLink('stripe', { label: 'order received + pay link', buttonIds: ['retry_payment'] })),
      turn(pay('success'), { label: 'order confirmed', text: phrases('order confirmed') }, { label: 'receipt', type: 'document' }, optIn('boutique')),
      completionMenu('boutique', 'my orders'),
    ],
  },
  {
    id: 'c02', area: 'shopping', shop: 'kitchen', title: 'Kitchen: pickup order, Paystack test card, confirmed, menu',
    turns: [
      ...enter('kitchen'),
      ...kitchenToSummary(),
      turn(tap('confirm_order'), { label: 'order received + pay link', text: phrases('order received', 'checkout.paystack.com') },
        { label: 'pay buttons', type: 'buttons', idPrefixes: ['i_paid_ref:'] }),
      turn(pay('success'), { label: 'order confirmed', text: phrases('order confirmed') }, { label: 'receipt', type: 'document' }, optIn('kitchen')),
      completionMenu('kitchen', 'my orders'),
    ],
  },
  {
    id: 'c03', area: 'shopping', shop: 'boutique', title: 'Boutique: cancel at checkout returns to the main menu',
    turns: [
      ...enter('boutique'),
      turn(pick(CAP.boutique), { label: 'catalog', type: 'list', rowIds: [TEE] }),
      turn(pick(TEE, true), { label: 'sizes', type: 'list', rowIds: [TEE_S] }),
      turn(pick(TEE_S, true), { label: 'quantity', type: 'buttons', buttonIds: ['1'] }),
      turn(tap('1'), { label: 'cart', type: 'list', rowIds: ['checkout'] }),
      turn(pick('checkout'), { label: 'delivery zones', type: 'list', rowIds: [BOUTIQUE_ZONE] }),
      turn(text('cancel'), mainMenu('boutique', 'main menu after cancel')),
    ],
  },
  {
    id: 'c04', area: 'shopping', shop: 'boutique', title: 'Boutique: out-of-stock size is not offered; another size can be picked',
    turns: [
      ...enter('boutique'),
      turn(pick(CAP.boutique), { label: 'catalog', type: 'list', rowIds: [TEE] }),
      turn(pick(TEE, true), { label: 'sizes without L', type: 'list', rowIds: [TEE_S, TEE_M], absentIds: [TEE_L] }),
      turn(pick(TEE_M, true), { label: 'quantity', type: 'buttons', buttonIds: ['1'] }),
      turn(tap('1'), { label: 'added', text: phrases('QA T-Shirt (M) x1 added') }, { label: 'cart', type: 'list', rowIds: ['checkout'] }),
    ],
  },
  {
    id: 'c05', area: 'appointment', shop: 'salon', group: 'G1', title: 'Salon: deposit with the Stripe test card, confirmed with balance, menu',
    turns: [
      ...enter('salon'),
      ...salonBooking(DEPOSIT_CUT),
      turn(tap('skip_email'), payLink('stripe', { label: 'booking + deposit link', text: phrases('appointment confirmed', 'checkout.stripe.com/c/pay/cs_test_') })),
      turn(pay('success'), { label: 'confirmed with balance', text: phrases('appointment confirmed', 'remaining balance') }, { label: 'receipt', type: 'document' }, optIn('salon')),
      completionMenu('salon', 'my bookings'),
    ],
  },
  {
    id: 'c06', area: 'appointment', shop: 'salon', group: 'G2', title: 'Salon: no-deposit service confirmed without payment, menu',
    turns: [
      ...enter('salon'),
      ...salonBooking(QUICK_TRIM),
      { send: tap('skip_email'), expect: [{ label: 'booking confirmed', text: phrases('booking confirmed') }, optIn('salon')], forbid: ['pay here'] },
      completionMenu('salon', 'my bookings'),
    ],
  },
  {
    id: 'c07', area: 'appointment', shop: 'salon', group: 'G2', after: ['c06'], title: "Salon: My Bookings, cancel chat 6's booking, menu",
    turns: [
      ...enter('salon'),
      turn(pick('cap_my_account'), { label: 'my account', type: 'list', rowIds: ['acct_bookings'] }),
      turn(pick('acct_bookings'), { label: 'bookings', type: 'list', idPrefixes: ['booking_'] }),
      turn(pickPrefix('booking_'), { label: 'booking detail', text: phrases('QA Salon', 'status: confirmed') },
        { label: 'booking actions', type: 'buttons', buttonIds: ['cancel_booking', 'back_bookings'] }),
      // A free cancellation ends with text navigation (executor's state-neutral exit), not a buttons menu.
      turn(tap('cancel_booking'), { label: 'cancelled + next steps', type: 'text', text: phrases('booking cancelled', 'my bookings') }),
    ],
  },
  {
    id: 'c08', area: 'reservation', shop: 'lounge', title: 'Lounge: table for 4, confirmed, menu',
    turns: [...enter('lounge'), ...loungeToGuests(BOOTH_FOR_6), ...loungeConfirm('4')],
  },
  {
    id: 'c09', area: 'reservation', shop: 'lounge', title: 'Lounge: "back" twice returns to the earlier steps, then finish',
    turns: [
      ...enter('lounge'),
      ...loungeToGuests(BOOTH_FOR_6),
      turn(text('back'), { label: 'back to times', type: 'list', text: phrases('pick a time') }),
      turn(text('back'), { label: 'back to dates', type: 'buttons', idPrefixes: ['date_'] }),
      turn(tapPrefix('date_'), { label: 'times', type: 'list', text: phrases('pick a time') }),
      turn(pickSlot(), { label: 'guests', type: 'buttons', text: phrases('how many guests') }),
      ...loungeConfirm('4'),
    ],
  },
  {
    id: 'c10', area: 'payments', shop: 'kitchen', group: 'G3', title: "Kitchen: bank transfer, I've sent it, \"we'll confirm\" + menu",
    turns: [
      ...enter('kitchen'),
      ...kitchenToSummary(),
      turn(tap('confirm_order'), { label: 'bank transfer offered', type: 'buttons', buttonIds: ['sent_transfer'], idPrefixes: ['i_paid_ref:'] }),
      turn(tap('sent_transfer'), { label: 'reference prompt', text: phrases('transaction reference') }),
      turn(text('QATXN0010'), { label: "we'll confirm", text: phrases('transfer reference received', 'will review and confirm') },
        { label: 'next steps', text: phrases('my orders', 'menu') }),
    ],
  },
  {
    id: 'c11', area: 'payments', shop: 'kitchen', group: 'G3', after: ['c10'], title: "Kitchen: I've Paid tapped again gives no second confirmation",
    turns: [
      { send: tap('sent_transfer'), expect: [], forbid: ['transfer reference received'] },
      { send: text('QATXN0010'), expect: [], forbid: ['transfer reference received'] },
    ],
  },
  {
    id: 'c12', area: 'payments', shop: 'salon', title: 'Salon: declined Stripe test card, then retry',
    turns: [
      ...enter('salon'),
      ...salonBooking(DEPOSIT_CUT),
      turn(tap('skip_email'), payLink('stripe', { label: 'deposit link', buttonIds: ['retry_payment'] })),
      // Stripe shows the decline on its hosted page and sends the bot nothing (slice 5 checks the page).
      { send: pay('decline'), expect: [], only: true },
      // The declined checkout is still open, so the bot fails closed: no second link while the first
      // can still be paid (lib/payments/provider-adapters.ts, Owner 2026-12-31 "keep it, test as is").
      { send: tap('retry_payment'), forbid: ['checkout.stripe.com'], expect: [
        { label: 'still verifying, no new link', text: phrases(getFlowCopy('en', 'payment.still_verifying')) },
        { label: "I've Paid offered again", type: 'buttons', idPrefixes: ['i_paid_ref:'] }] },
      // In process only (staging cannot expire a session mid-run): once Stripe expires the checkout
      // unpaid, the same button sends a fresh link (the harness also checks it is a new session).
      { send: pay('expire'), expect: [], inProcessOnly: true },
      { send: tap('retry_payment'), inProcessOnly: true, expect: [payLink('stripe', { label: 'fresh link after expiry' })] },
    ],
  },
  {
    id: 'c13', area: 'payments', shop: 'boutique', title: 'Boutique: unpaid link, "menu", old pay button handled',
    turns: [
      ...enter('boutique'),
      ...boutiqueToSummary(),
      turn(tap('confirm_order'), payLink('stripe', { label: 'pay link' })),
      turn(text('menu'), mainMenu('boutique')),
      { send: tapPrefix('i_paid_ref:'), expect: [{ label: 'old pay button answered', type: 'text' }] },
    ],
  },
  {
    id: 'c14', area: 'payments', shop: 'boutique', title: 'Boutique: Make a Payment with the Stripe test card, receipt + menu',
    turns: [
      ...enter('boutique'),
      turn(pick('cap_payment'), { label: 'payment types', type: 'list', rowIds: [BOUTIQUE_PAYMENT] }),
      turn(pick(BOUTIQUE_PAYMENT, true), { label: 'payment summary', type: 'buttons', buttonIds: ['confirm', 'go_back'] }),
      turn(tap('confirm'), { label: 'name prompt', text: phrases('full name') }),
      turn(text('QA Customer'), payLink('stripe', { label: 'payment link' })),
      turn(pay('success'), { label: 'receipt', type: 'document' }, optIn('boutique')),
      completionMenu('boutique', 'history'),
    ],
  },
  {
    id: 'c15', area: 'language', shop: 'kitchen', title: "Kitchen in Pidgin: full order, bank transfer, I've sent it",
    turns: [
      ...enter('kitchen'),
      ...switchLanguage('kitchen', 'pcm', ['cap_ordering']),
      ...kitchenToSummary(),
      turn(tap('confirm_order'), { label: 'pidgin order received', text: { template: getFlowCopy('pcm', 'ordering.order_received') } },
        { label: 'bank transfer offered', buttonIds: ['sent_transfer'] }),
      turn(tap('sent_transfer'), { label: 'reference prompt', idPrefixes: ['i_paid_ref:'] }),
      // That reply goes through the AI translator (ctx.t), so on staging its wording is Pidgin, not fixed:
      // check what translation keeps, the shop name and the bot's own WA- reference.
      turn(text('QATXN0015'), { label: "we'll confirm (any wording)", text: phrases('QA Kitchen', 'WA-') }),
      // The Pidgin choice outlives the transaction: back in the shop, its menu speaks Pidgin, ids intact.
      // (By bot code: "menu" after this ending opens the directory instead; reported on #1665.)
      turn(text(CODE.kitchen), { label: 'pidgin menu', type: 'list', rowIds: [CAP.kitchen], text: phrases(getFlowCopy('pcm', 'menu.what_to_do')) }),
    ],
  },
  {
    id: 'c16', area: 'language', shop: 'lounge', title: 'Lounge: yo, ig, ha menus, back to English; tw, fr, es menu opens',
    turns: [
      ...enter('lounge'),
      ...switchLanguage('lounge', 'yo', [CAP.lounge]),
      ...switchLanguage('lounge', 'ig', [CAP.lounge]),
      ...switchLanguage('lounge', 'ha', [CAP.lounge]),
      ...switchLanguage('lounge', 'en', [CAP.lounge]),
      // Uncertified languages (Q4 answer A): the menu opens with the right IDs; wording not asserted.
      turn(text('switch to twi'), { label: 'tw: menu opens', buttonIds: [CAP.lounge, 'change_language'] }),
      turn(text('switch to french'), { label: 'fr: menu opens', buttonIds: [CAP.lounge, 'change_language'] }),
      turn(text('switch to spanish'), { label: 'es: menu opens', buttonIds: [CAP.lounge, 'change_language'] }),
    ],
  },
  {
    id: 'c17', area: 'escape', shop: 'lounge', title: 'Lounge: help, home, restart, exit mid-flow; "Hi" welcomes',
    turns: [
      ...enter('lounge'),
      turn(pick(CAP.lounge), { label: 'seating', type: 'list', rowIds: [BOOTH_FOR_6] }),
      turn(text('help'), { label: 'help', text: phrases('how can i help', 'commands') }),
      turn(text('home'), { label: 'home', idPrefixes: ['dir_'] }),
      turn(text(CODE.lounge), { label: 'back in the shop' }),
      // A multi-language shop starts over at its language picker.
      turn(text('restart'), { label: 'restart', type: 'list', header: QA_SHOPS.lounge.name, rowIds: ['lang_pick_en'] }),
      turn(text(CODE.lounge), { label: 'back in the shop' }),
      turn(text('exit'), { label: 'goodbye', buttonIds: ['go_back_biz', 'switch_biz'] }),
      turn(text('Hi'), { label: 'welcome', idPrefixes: ['dir_'] }),
    ],
  },
  {
    id: 'c18', area: 'escape', shop: 'kitchen', title: 'Kitchen in Pidgin: cancel, back, start again, help, home, exit aliases',
    turns: [
      ...enter('kitchen'),
      ...switchLanguage('kitchen', 'pcm', ['cap_ordering']),
      turn(pick(CAP.kitchen), { label: 'catalog', type: 'list', rowIds: [CHAPMAN] }),
      turn(text('back'), mainMenu('kitchen', 'back to menu')),
      turn(pick(CAP.kitchen), { label: 'catalog', type: 'list', rowIds: [CHAPMAN] }),
      turn(text('abeg cancel am'), mainMenu('kitchen', 'cancel')),
      turn(text('abeg start again'), mainMenu('kitchen', 'start again')),
      turn(text('help'), { label: 'help', text: phrases('commands') }),
      turn(pick(CAP.kitchen), { label: 'catalog', type: 'list', rowIds: [CHAPMAN] }),
      turn(text('comot'), { label: 'exit', buttonIds: ['go_back_biz', 'switch_biz'] }),
      turn(text(CODE.kitchen), { label: 'back in the shop' }),
      turn(text('home'), { label: 'home', idPrefixes: ['dir_'] }),
    ],
  },
  {
    id: 'c19', area: 'returning', shop: 'salon', group: 'G1', after: ['c05'], title: "Salon: same number as chat 5 gets the returning greeting",
    turns: [
      turn(text(CODE.salon), { label: 'returning greeting', type: 'buttons', buttonIds: ['quick_rebook', 'browse_menu'], text: phrases('welcome back') }),
      turn(tap('browse_menu'), mainMenu('salon')),
    ],
  },
  {
    id: 'c20', area: 'shared-number', shop: 'boutique', title: "Boutique session, type Salon's bot code, switches to Salon",
    turns: [
      ...enter('boutique'),
      turn(pick(CAP.boutique), { label: 'catalog', type: 'list', rowIds: [TEE] }),
      // First visit shows Salon's language picker, later visits its menu: both are Salon's list.
      turn(text(CODE.salon), { label: 'switched to Salon', type: 'list', header: QA_SHOPS.salon.name }),
    ],
  },
]);

/**
 * B4 canary (c00), only in a `canary=true` run: it enters QA Lounge and expects a button the bot
 * never sends, so it must fail at step 1 with that id named. A canary run passes only when c00
 * fails that way and every other chat passes (scripts/bot-convo-tester/report.ts `verdict`).
 */
export const CANARY_BUTTON = 'canary_never_sent';
export const CANARY: ChatScript = Object.freeze({
  id: 'c00', area: 'canary', shop: 'lounge', title: 'Canary: expects a button the bot never sends',
  turns: [turn(text(CODE.lounge), { label: 'CANARY (must fail)', buttonIds: [CANARY_BUTTON] })],
});

/** The chats of one run, in order: the canary first when asked for, then c01–c20. */
export const chatsForRun = (canary: boolean): ChatScript[] => (canary ? [CANARY, ...CHATS] : [...CHATS]);
