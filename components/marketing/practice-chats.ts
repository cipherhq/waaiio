import { fillFlowCopy, getFlowCopy } from '@/lib/bot/flows/flow-localization';
import { getCategoryLabels, entityTitle } from '@/lib/categoryConfig';
import { formatCurrency } from '@/lib/constants';
import { CUSTOMER_WA } from '@/lib/rider-dispatch/whatsapp-copy';
import { getPoweredByInteractiveFooter } from '@/lib/whitelabel';

/**
 * What the practice chat says (PracticeChat.tsx). The shops and people are made up and the chats are shortened, but
 * the words are the bot's: they come from the bot's own copy, so they change when the bot changes. Lines the bot
 * builds inside its flows have no copy to share. They are typed here, and lib/__tests__/practice-chat.test.tsx
 * checks each one against the flow it comes from.
 *
 * Runs on the server only: the bot's copy holds every language and is far too big to send to visitors.
 *
 * `{name}` is filled in from the customer's choices. `[words]` are shown as a link, and go nowhere.
 */
export type Vars = Record<string, string>;

export interface Choice {
  label: string;
  /** Small line under the label in a list. */
  note?: string;
  /** The step this leads to. 'start' begins again, and 'cancelled' forgets the choices. Without it the visitor is told this chat is shorter than the real one. */
  to?: string;
  set?: Vars;
  /** How many lines of the shop's side are finished after this. */
  done?: number;
  /** Said when there is no `to`, in place of the usual words. */
  tip?: string;
}

export interface Bubble {
  head?: string;
  body?: string;
  foot?: string;
  buttons?: Choice[];
  list?: { button: string; title: string; rows: Choice[] };
  /** File name of the payment receipt. */
  receipt?: string;
  /** What the message with the tickets says. */
  tickets?: string;
  /** The customer types this answer. */
  ask?: { name: string; example: string; to: string };
  /** Time passes: a practice button under the message, not part of WhatsApp. */
  skip?: Choice;
}

export interface Practice {
  tab: string;
  shop: string;
  /** The shop's side, one line at a time. A line with a blank still to fill says "Waiting". */
  progress: [title: string, words: string][];
  steps: Record<string, Bubble[]>;
}

export type PracticeId = 'order' | 'delivery' | 'book' | 'ticket';

const say = (key: string, values: Record<string, string> = {}) => fillFlowCopy('en', key, values);
const naira = (amount: number) => formatCurrency(amount, 'NG');
const dollars = (amount: number) => formatCurrency(amount, 'US');

const foot = say('nav.footer');
const link = '[practice link, nothing is charged]';

const greeting = (shop: string, words: string) =>
  [`Welcome to ${shop}! ${words}`, say('greeting.powered_by'), say('greeting.cancel_hint'), say('menu.what_to_do')].join('\n\n');

/** The one-choice menu every chat with a shop opens with. */
const menu = (shop: string, words: string, capability: string, to: string): Bubble =>
  ({ foot, head: shop, body: greeting(shop, words), list: { button: say('nav.view_options'), title: shop, rows: [{ label: say(capability), to }] } });

/** The buttons under every payment link. */
const payment = (done: number, set?: Vars): Choice[] => [
  { label: say('payment.ive_paid'), to: 'paid', done, set },
  { label: say('payment.get_new_link'), to: 'pay' },
  { label: say('nav.cancel'), to: 'cancelled' },
];

/** The message after a payment (lib/payments/send-confirmation.ts). */
const confirmation = (title: string, shop: string, what: string, amount: string, ref: string) =>
  [say(title), `🏢 ${shop}`, `📋 ${what}`, `💰 ${say('confirm.lbl_amount')} ${amount}`, `🔑 ${say('confirm.lbl_ref')} *${ref}*`, say('confirm.thank_payment')].join('\n');

const receipt = (ref: string): Bubble => ({ receipt: `receipt-${ref}.pdf`, body: say('notification.receipt_caption') });

const nextSteps = (again: string, mine: string): Bubble => ({
  body: say('menu.what_next'),
  foot: getPoweredByInteractiveFooter('free'),
  buttons: [{ label: say(again), to: 'start' }, { label: say(mine) }, { label: say('nav.view_options'), to: 'start' }],
});

const cancelled: Bubble[] = [{ body: say('nav.cancelled') }];

const customer = '👤 Ngozi Bello';
const summaryButtons: Choice[] = [
  { label: say('payment.accept_confirm'), to: 'pay', done: 1 },
  { label: say('ordering.add_items') },
  { label: say('ordering.edit_order') },
];

/**
 * The payment link for an order. The bot's own message lists the items a second time under "Order Confirmed!",
 * before anyone has paid. Here it is only the reference, the total and the link.
 */
const orderPayment = (shop: string, ref: string): Bubble => ({
  foot,
  body: [
    `🛒 ${shop}\n🔑 ${say('confirm.lbl_ref')} *${ref}*`,
    `💰 *${say('confirm.lbl_total')} {total}*`,
    say('ordering.pay_here', { paymentUrl: link, autoConfirm: say('ordering.auto_confirm') }),
  ].join('\n\n'),
});

function orderFood(): Practice {
  const shop = 'Fresh Kitchen';
  const ref = 'DEMO-8134';
  const dish = (item: string, price: number): Choice => ({
    label: item, note: naira(price), to: 'quantity',
    set: { item, price: naira(price), total1: naira(price), total2: naira(price * 2), total3: naira(price * 3) },
  });
  return {
    tab: 'Order food',
    shop,
    progress: [
      ['New chat', 'A customer opened your shop link.'],
      ['Order placed', '{count} x {item}, for pickup.'],
      ['Payment received', '{total}. The receipt went out on WhatsApp.'],
      ['Your turn', 'Cook it, then tap Ready. We tell the customer.'],
    ],
    steps: {
      start: [menu(shop, '🛍️ Browse our products and place an order.', 'cap.ordering', 'catalog')],
      catalog: [{
        foot,
        head: say('ordering.our_catalog'),
        body: say('ordering.welcome', { businessName: shop, emoji: '🛍️', noun: say('ordering.our_catalog').toLowerCase() }),
        list: { button: say('ordering.browse'), title: say('ordering.our_catalog'), rows: [dish('Jollof Rice', 2500), dish('Fried Rice', 2800)] },
      }],
      quantity: [{
        foot,
        body: `*{item}* — {price}\n\n${say('ordering.how_many')}`,
        buttons: ['1', '2', '3'].map((n) => ({ label: n, to: 'cart', set: { count: n, total: `{total${n}}` } })),
      }],
      cart: [
        { body: '✅ *{item}* x{count} added!\n\n🛒 Cart: 1 item — *{total}*' },
        {
          foot,
          head: say('ordering.checkout_confirm'),
          body: say('ordering.add_more_items'),
          list: {
            button: say('nav.view_options'), title: say('ordering.checkout_confirm'),
            rows: [{ label: say('ordering.checkout_confirm'), note: say('ordering.total_label', { amount: '{total}' }), to: 'receive' }],
          },
        },
      ],
      receive: [{
        foot,
        body: say('ordering.delivery_or_pickup'),
        buttons: [
          { label: say('ordering.delivery'), tip: 'This one is for pickup. To follow a delivery, choose “Get a delivery” above the chat.' },
          { label: say('ordering.pickup'), to: 'summary' },
        ],
      }],
      summary: [{
        foot,
        body: `${say('ordering.order_summary')}\n\n• {item} x{count} — {total}\n\n💰 *Total: {total}*\n\n${customer}\n🏪 Pickup`,
        buttons: summaryButtons,
      }],
      pay: [{ ...orderPayment(shop, ref), buttons: payment(3) }],
      paid: [{ body: confirmation('confirm.order_confirmed', shop, `Order ${ref}`, '{total}', ref) }, receipt(ref), nextSteps('post.order_again', 'account.my_orders')],
      cancelled,
    },
  };
}

function getDelivery(): Practice {
  const shop = 'Fresh Kitchen';
  const ref = 'DEMO-2207';
  const rider = 'Tunde';
  const food = 2500;
  const zone = (name: string, fee: number): Choice => ({ label: name, note: naira(fee), to: 'address', set: { zone: name, fee: naira(fee), total: naira(food + fee) } });
  const pickedUp: Choice = { label: 'Skip ahead: the food is picked up', to: 'onTheWay', done: 3 };
  const atTheDoor: Choice = { label: `Skip ahead: ${rider} is at the door`, to: 'delivered', done: 4, set: { atTheDoor: rider } };
  const answers = (track: string, thanks: string): Choice[] => [{ label: CUSTOMER_WA.buttons.track, to: track }, { label: CUSTOMER_WA.buttons.allGood, to: thanks }];
  return {
    tab: 'Get a delivery',
    shop,
    progress: [
      ['Paid order comes in', 'Jollof Rice, for delivery to {paidZone}.'],
      ['You tap Ready', 'Riders on duty get the job on WhatsApp.'],
      [`${rider} takes it`, 'You check the pickup code, then hand over the food.'],
      ['Delivered', '{atTheDoor} enters the customer’s code. The order closes.'],
    ],
    steps: {
      start: [
        { body: `✅ *Jollof Rice* x1 added!\n\n🛒 Cart: 1 item — *${naira(food)}*` },
        {
          foot,
          head: say('ordering.delivery_zone'),
          body: say('ordering.select_zone'),
          list: { button: say('ordering.choose_zone'), title: say('ordering.delivery_zone'), rows: [zone('Yaba', 1200), zone('Surulere', 1500)] },
        },
      ],
      address: [{ body: `${say('ordering.enter_address')}\n\n${foot}`, ask: { name: 'address', example: '12 Example Street', to: 'checkAddress' } }],
      checkAddress: [{
        foot,
        body: '📍 Your delivery address:\n\n*{address}*\n\nIs this correct?',
        buttons: [{ label: say('ordering.address_correct'), to: 'summary' }, { label: say('ordering.change_address'), to: 'address' }],
      }],
      summary: [{
        foot,
        body: `${say('ordering.order_summary')}\n\n• Jollof Rice x1 — ${naira(food)}\n🚚 {zone}: {fee}\n\n💰 *Total: {total}*\n\n${customer}\n📍 {address}`,
        buttons: summaryButtons.map((b) => ({ ...b, done: undefined })),
      }],
      pay: [{ ...orderPayment(shop, ref), buttons: payment(1, { paidZone: '{zone}' }) }],
      paid: [
        { body: confirmation('confirm.order_confirmed', shop, `Order ${ref}`, '{total}', ref) },
        { ...receipt(ref), skip: { label: 'Skip ahead: a rider takes the job', to: 'taken', done: 2 } },
      ],
      taken: [{ body: CUSTOMER_WA.accepted(ref, shop), buttons: answers('trackTaken', 'thanksTaken'), skip: pickedUp }],
      trackTaken: [{ body: CUSTOMER_WA.trackAccepted(ref, 2), skip: pickedUp }],
      thanksTaken: [{ body: CUSTOMER_WA.thanks, skip: pickedUp }],
      onTheWay: [{ body: CUSTOMER_WA.onTheWay(ref, shop, rider, '4071'), buttons: answers('trackOnTheWay', 'thanksOnTheWay'), skip: atTheDoor }],
      trackOnTheWay: [{ body: CUSTOMER_WA.trackPickedUp(ref, 10), skip: atTheDoor }],
      thanksOnTheWay: [{ body: CUSTOMER_WA.thanks, skip: atTheDoor }],
      delivered: [{ ...nextSteps('post.order_again', 'account.my_orders'), body: CUSTOMER_WA.delivered(ref, shop) }],
      cancelled,
    },
  };
}

function bookSalon(): Practice {
  const shop = 'Bella’s Salon';
  const ref = 'DEMO-4291';
  const labels = getCategoryLabels('salon');
  const deposit = 10;
  const service = (name: string, price: number, time: string): Choice => ({
    label: name, note: `${dollars(price)} • ${time}`, to: 'date', set: { service: name, price: dollars(price), balance: dollars(price - deposit) },
  });
  const person = (name: string): Choice => ({ label: name, to: 'time', set: { with: `\n👤 With: ${name}` } });
  const slot = (time: string): Choice => ({ label: time, to: 'summary', done: 1, set: { time } });
  return {
    tab: 'Book a salon',
    shop,
    progress: [
      ['New chat', 'A customer scanned the QR code on your door.'],
      ['Booking started', '{service}, {date} at {time}.'],
      ['Deposit paid', `${dollars(deposit)} received. The slot is now taken in your calendar.`],
      ['Reminder set', 'We message the customer before the visit.'],
    ],
    steps: {
      start: [menu(shop, `${labels.confirmationEmoji} Book your next appointment.`, 'cap.scheduling', 'service')],
      service: [{
        foot,
        head: say('booking.service_title'),
        body: `What would you like to ${labels.actionVerb.toLowerCase()}?`,
        list: { button: say('nav.choose'), title: say('booking.service_title'), rows: [service('Manicure', 35, '45min'), service('Pedicure', 45, '1hr')] },
      }],
      date: [{
        foot,
        body: `${say('booking.date_default')}\n\n${say('booking.type_date_hint')}`,
        // PracticeChat.tsx works out {tomorrow…} on the visitor's own clock.
        buttons: [{ label: 'Tomorrow ({tomorrowDay})', to: 'staff', set: { date: '{tomorrow}', fullDate: '{tomorrowInFull}' } }, { label: say('booking.pick_a_date') }],
      }],
      staff: [{
        foot,
        body: say('booking.staff_who'),
        buttons: [person('Amaka'), person('Renee'), { label: say('booking.any_available'), to: 'time', set: { with: '' } }],
      }],
      time: [{
        foot,
        head: say('booking.select_time'),
        body: 'Pick a time on {date}:',
        list: { button: say('booking.choose_time'), title: say('booking.select_time'), rows: [slot('2:00 PM'), slot('4:15 PM'), slot('5:00 PM')] },
      }],
      summary: [{
        foot,
        body: `📋 *${entityTitle(labels)} Summary*\n\n${labels.confirmationEmoji} ${shop}\n📌 {service}{with}\n📅 {fullDate}\n🕐 {time}\n💰 Total: {price} (Deposit: ${dollars(deposit)})\n\n${say('booking.confirm_question')}`,
        buttons: [{ label: say('payment.accept_confirm'), to: 'pay' }, { label: say('nav.cancel'), to: 'cancelled' }],
      }],
      pay: [{
        foot,
        body: `${labels.confirmationEmoji} ${shop}{with}\n📅 {fullDate}\n🕐 {time}\n🔑 Ref: *${ref}*\n\n💳 *Deposit: ${dollars(deposit)}*\n\n${say('payment.pay_here')}\n${link}\n\n${say('payment.auto_confirm')}`,
        buttons: payment(4),
      }],
      paid: [
        { body: `${confirmation('confirm.appointment_confirmed', shop, '{service}', dollars(deposit), ref)}\n\n💳 ${say('confirm.lbl_remaining_balance')} *{balance}*\n\n📅 Add to calendar: [practice link]` },
        receipt(ref),
        nextSteps('post.book_again', 'post.my_bookings'),
      ],
      cancelled,
    },
  };
}

function buyTicket(): Practice {
  const shop = 'Palmwine Social';
  const ref = 'SAMPLE-6720';
  const event = 'Rooftop Highlife Night';
  const day = 'Saturday, 15 May';
  const price = 15000;
  const amount = (count: number, key: string): Choice => ({
    label: say(key), to: 'summary', set: { count: String(count), tickets: say(key), total: naira(price * count), ticketLabel: count > 1 ? 'tickets' : 'ticket' },
  });
  return {
    tab: 'Buy a ticket',
    shop,
    progress: [
      ['New chat', 'Someone tapped the link on your flyer.'],
      ['Tickets reserved', `{tickets} for ${event}.`],
      ['Payment received', '{total}. Tickets sent on WhatsApp.'],
      ['At the door', 'Scan each QR code with your phone. Used tickets are flagged.'],
    ],
    steps: {
      start: [{
        foot,
        head: say('ticketing.events_title'),
        body: `🎟️ Events at ${shop}:\n\nType *cancel* to exit.`,
        list: { button: say('ticketing.view_events'), title: say('ticketing.events_title'), rows: [{ label: event, note: `15 May • ${naira(price)} • 180 left`, to: 'quantity' }] },
      }],
      quantity: [
        { body: `🎟️ *${event}*\n📅 ${day}\n📍 The Terrace, Lagos\n💰 ${naira(price)} per ticket\n🎫 180 tickets available` },
        { foot, body: 'How many tickets? (max 10)', buttons: [amount(1, 'ticketing.one_ticket'), amount(2, 'ticketing.two_tickets'), amount(4, 'ticketing.four_tickets')] },
      ],
      summary: [{
        foot,
        body: `${say('ticketing.ticket_summary')}\n\n🎪 ${event}\n📅 ${day}\n📍 The Terrace, Lagos\n🎟️ {tickets}\n💰 Total: {total}`,
        buttons: [{ label: say('payment.accept_confirm'), to: 'pay', done: 1 }, { label: say('nav.cancel'), to: 'cancelled' }],
      }],
      pay: [{
        foot,
        body: `${say('ticketing.tickets_reserved')}\n\n🎟️ ${event}\n📅 ${day}\n🎟️ {tickets}\n💰 {total}\n🔑 Ref: *${ref}*\n\n💳 ${say('payment.pay_here')}\n${link}\n\n${say('payment.auto_confirm')}`,
        buttons: payment(3),
      }],
      paid: [
        { body: confirmation('confirm.ticket_confirmed', shop, event, '{total}', ref) },
        { tickets: `${event} - Tickets.pdf`, body: say('notification.ticket_pdf_caption', { quantity: '{count}', ticketLabel: '{ticketLabel}', eventName: event }) },
        nextSteps('post.buy_more_tickets', 'post.my_tickets'),
      ],
      cancelled,
    },
  };
}

export const PRACTICE_CHATS: Record<PracticeId, Practice> = { order: orderFood(), delivery: getDelivery(), book: bookSalon(), ticket: buyTicket() };
