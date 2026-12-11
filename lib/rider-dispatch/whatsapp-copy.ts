/**
 * Rider dispatch step 1, slice C: the WhatsApp words riders, customers and the owner (ADD RIDER) see.
 * English text is the approved wording of requirements r9.1 §3 (Owner Q17, 2026-12-08). Other languages
 * (Q11: en, pcm, yo, ig) go through the existing certified translation path at send time
 * (resolveProactiveLocalization), with refs, codes, names and links protected; Yoruba and Igbo still need
 * the native check before the switch goes on.
 */

/** Rider messages (S-W8 to S-W54). */
export const RIDER_WA = {
  ownNumber: (shop: string, link: string) => `${shop} uses its own WhatsApp number. Send *On duty* there: ${link}`, // S-W8
  onDutyOne: (shop: string) => `✅ You're on duty for *${shop}*. New delivery jobs will come here. Send *Off duty* when you finish.`, // S-W9
  onDutyMany: (shops: string[]) => `✅ You're on duty for: ${shops.join(', ')}. Each job says which shop it's from. Send *Off duty* when you finish.`, // S-W9c
  // On duty hint (Q8 = A, Owner-approved 2026-12-10): added to S-W9/S-W9c on Waaiio's shared number only (F32).
  maxJobsHint: 'Send *Max jobs* to carry more than one job.',
  otherNumber: (shop: string, link: string) => `To get jobs from ${shop}, send *On duty* here: ${link}`, // S-W9d
  switchOffList: 'Stop jobs from which shop for now?', // S-W9e
  switchedOff: (shop: string) => `OK, no more jobs from ${shop} until you send *On duty* again.`, // S-W9e
  // S-W10 + S-W12c; pickup and drop-off areas (Owner 2026-12-10, approved wording). A missing line is left out.
  // M614 (W8, Owner-approved 2026-12-11): the package line after the items; left out when neither size nor weight is known.
  offer: (o: { shop: string; pickupArea: string | null; dropoffArea: string | null; items: number; pkg?: string | null; ref: string; ready: string }) =>
    `🛵 *New delivery job — ${o.shop}*\n\n`
    + (o.pickupArea ? `📍 Pick up: ${o.pickupArea}\n` : '') + (o.dropoffArea ? `🏠 Drop off: ${o.dropoffArea}\n` : '')
    + `🛍️ Items: ${o.items}\n` + (o.pkg ? `📦 ${o.pkg}\n` : '') + `${o.ready}\nOrder: ${o.ref}\n\nFirst rider to accept gets it.`,
  readyAt: (time: string) => `⏰ Ready at ${time}`, // S-W12c
  readyNow: '⏰ Ready now', // S-W12c
  // S-MJ3 (replaces S-W11e): shared number and web. "1 job" for one (plural agreement, flagged in the PR).
  full: (held: number, max: number) =>
    `You have ${held} ${held === 1 ? 'job' : 'jobs'} and your limit is ${max}. Finish one first, or send *Max jobs* to change it.`,
  fullOwnNumber: "You can't take this job right now.", // S-MJ3o: a shop's own number, no reason and no count (F31)
  taken: 'This order has already been taken.', // S-W11a
  tooLate: 'Too late — this job is closed.', // S-W11b
  invalid: 'This button is no longer valid.', // S-W11c
  alreadyAccepted: 'You already accepted this job.', // S-W11d
  alreadyGiven: "You've already been handed this order.", // S-W11d (grammar fixed, flagged in the PR)
  alreadyDelivered: 'You already marked it delivered.', // S-W11d
  // S-W12 / S-W12b (+ S-W12c, Q35); map links, order note, first name only (Owner 2026-12-10, approved wording).
  job: (o: { given: boolean; shop: string; ref: string; pickup: string; pickupMap: string | null; dropoff: string; dropoffMap: string | null;
    customer: string; phone: string; items: string; pkg?: string | null; note: string | null; ready: string; shopPhone: string | null; code: string | null }) =>
    `${o.given ? `📦 *${o.shop}* gave you job ${o.ref}` : `✅ Job accepted — *${o.shop}* · ${o.ref}`}\n\n`
    + `📍 Pick up: ${o.pickup}` + (o.pickupMap ? `\n🗺️ ${o.pickupMap}` : '') + '\n\n'
    + `🏠 Drop off: ${o.dropoff}` + (o.dropoffMap ? `\n🗺️ ${o.dropoffMap}` : '') + '\n\n'
    + `👤 ${o.customer} · ${o.phone}\n🛍️ ${o.items}` + (o.pkg ? `\n📦 ${o.pkg}` : '') + (o.note ? `\n📝 Note: ${o.note}` : '') + `\n${o.ready}`
    + (o.shopPhone ? `\n📞 Shop: ${o.shopPhone}` : '')
    + (o.code ? `\n\n🔑 Your pickup code: *${o.code}*. Show it to the shop. They enter it to hand you the order.` : ''),
  photoCaption: (quantity: number, item: string) => `🖼️ ${quantity} × ${item}`, // item photo after Accept (Owner 2026-12-10, approved wording)
  pickupCode: (ref: string, code: string) => `🔑 Your pickup code for order ${ref} is *${code}*.`, // S-W12d
  takenBack: (shop: string, ref: string) => `${shop} has taken job ${ref} back. You don't need to collect it.`, // S-W12e
  pickupLocked: (ref: string, shop: string) => `Too many wrong pickup codes for order ${ref}. Please speak to ${shop}.`, // S-W50b
  arrived: (shop: string) => `👍 ${shop} knows you're here.`, // S-W12c
  pickedUp: (ref: string) => `👍 Picked up ${ref}. The customer knows you're on the way.`, // S-W13 (F17: names the order)
  // S-W13 with the drop-off repeated (Owner 2026-12-10, option D). Without an address, the plain S-W13 line is sent.
  pickedUpTo: (ref: string, dropoff: string, map: string | null) =>
    `👍 Picked up ${ref}. The customer knows you're on the way.\n\n🏠 ${dropoff}` + (map ? `\n🗺️ ${map}` : ''),
  delivered: (ref: string) => `🎉 Delivered — thank you! ${ref} is complete. You're still on duty.`, // S-W15
  cancelled: (ref: string, shop: string) => `❌ Order ${ref} from ${shop} was cancelled. Do not deliver it.`, // S-W16
  closed: (shop: string, ref: string) => `${shop} has closed job ${ref}. No action needed.`, // S-W16b
  moreTime: (shop: string, ref: string, time: string) => `⏱️ ${shop} needs more time: order ${ref} will be ready at ${time}.`, // S-W24
  offDuty: (shops: string[]) => `👋 You're off duty for ${shops.join(', ')}. Send *On duty* when you start again.`, // S-W17
  keepJob: (ref: string) => `You still have job ${ref}. Please finish it.`, // S-W17b
  keepJobs: (refs: string[]) => `You still have jobs ${refs.join(', ')}. Please finish them.`, // S-W17b, several jobs (F18)
  giveBack: (ref: string, shop: string) => `To give job ${ref} back, ask ${shop} to give it to another rider.`, // S-W17c
  stillOnDuty: (shop: string) => `Still working? Tap *Stay on duty* to keep getting jobs from ${shop}.`, // S-W18
  removed: (shop: string) => `You've been removed from ${shop}'s riders.`, // S-W19
  paused: (shop: string) => `⏸️ ${shop} has paused your jobs for now.`, // S-W19c
  resumed: (shop: string) => `▶️ ${shop} has resumed your jobs. Send *On duty* when you're working.`, // S-W19c
  leaveAsk: (shop: string) => `Stop being a rider for ${shop}? You won't get their jobs any more.`, // S-W51
  leaveDone: (shop: string) => `Done. You're no longer a rider for ${shop}.`, // S-W51
  leaveList: 'Leave which shop?', // S-W51
  stopList: 'Stop delivery jobs from which shop?', // S-W52
  stopAll: 'All of them', // S-W52
  stopDone: (shops: string[]) => `Done. You won't get jobs from ${shops.join(', ')} any more.`, // S-W52
  joined: (shop: string) => `✅ You're now a rider for *${shop}*. Tap *On duty* when you start work.`, // S-W45
  declined: (shop: string) => `OK, you won't get jobs from ${shop}.`, // S-W45
  invitesBlocked: 'OK, no shop can invite you again. To join a shop later, ask them for their rider link.', // S-W45
  leftShop: (shop: string, link: string) => `You left *${shop}*. To rejoin, send their rider link: ${link}`, // S-W45c
  invitedOnly: (shop: string) => `*${shop}* has invited you to be their delivery rider. Accept first to get their jobs.`, // S-W45b
  inviteExpired: 'This invite is for a different number or has expired. Ask the shop to invite you again.', // S-W46
  // F17: every message about one job names its order (Owner-approved wording 2026-12-10).
  askCode: (ref: string) => `Ask the customer for their 4-digit delivery code for order ${ref} and type it here.`, // S-W48
  codeWrong: (ref: string, left: number) => `That code isn't right for order ${ref}. ${left} tries left.`, // S-W49
  codeTimeUp: (ref: string) => `The code time for order ${ref} ran out. Tap *Delivered* again when you're with the customer.`, // S-W49b
  codeLocked: (ref: string, shop: string) => `Too many wrong codes for order ${ref}. ${shop} will confirm this delivery.`, // S-W50
  tapDelivered: "Tap *Delivered* on the order you're at, then type its code.", // S-MJ7: names no order, gives no count
  // Max jobs and My jobs (F2, F19; Owner-approved wording 2026-12-10).
  maxJobsAsk: '🛵 How many jobs can you carry at once?', // S-MJ1
  maxJobsRow: (n: number, now: boolean) => `${n} ${n === 1 ? 'job' : 'jobs'}${now ? ' (now)' : ''}`, // S-MJ1 rows
  maxJobsSaved: (n: number) => (n === 1 ? "✅ Saved. You'll get one job at a time." : `✅ Saved. You can hold up to ${n} jobs at once.`), // S-MJ2
  myJobsTitle: '📋 *Your jobs*', // S-MJ4
  myJobsToPickUp: '*To pick up*',
  myJobsPickedUp: '*Picked up*',
  myJobsDelivered: '*Delivered today*',
  myJobsMore: (n: number) => `+${n} more`, // F23
  myJobsNone: 'You have no jobs right now.', // S-MJ5
  myJobsOnWaaiio: 'To see all your jobs, send *My jobs* to Waaiio or open waaiio.com/rider.', // S-MJ6
  maxJobsOnWaaiio: 'To change how many jobs you carry, send *Max jobs* to Waaiio or open waaiio.com/rider.', // S-MJ6b
  // Rider web sign-in (F53, slice D). Sent as Waaiio from a shared number, never as a shop.
  loginAsk: (phrase: string) => `Sign in to Waaiio rider web on a new device? Check phrase: *${phrase}*. Only tap *Yes* if you are looking at waaiio.com/rider right now.`, // S-W54
  loginConfirmed: '✅ Signed in. Go back to the page.', // S-W54 Yes
  loginCancelled: 'OK, nothing changed.', // S-W54 No
  loginExpired: 'This sign-in has expired. Start again on waaiio.com/rider.', // S-W54 expired/used
  webSignedIn: '🔐 You signed in to Waaiio rider web on a new device. Not you? Tap *Sign out all devices*.', // S-W53
  webSignedOutAll: 'Signed out everywhere.', // S-W53 tap
  buttons: {
    offDuty: 'Off duty', onDuty: 'On duty', stayOnDuty: 'Stay on duty', switchOff: 'Switch off a shop',
    accept: 'Accept', cantTake: "Can't take it", atShop: "I'm at the shop", showCode: 'Show pickup code',
    delivered: 'Delivered', noThanks: 'No thanks', yesLeave: 'Yes, leave', no: 'No', listButton: 'Choose',
    yes: 'Yes', signOutAll: 'Sign out all devices',
  },
} as const;

/** Customer messages (S-W30 to S-W36). */
export const CUSTOMER_WA = {
  accepted: (ref: string, shop: string) => `🛵 A rider has your order *${ref}* from *${shop}*.`, // S-W30a
  collectAt: (time: string) => `The rider will collect it at about ${time}.`, // S-W30a addition
  onTheWay: (ref: string, shop: string, rider: string, code: string) => // S-W30 (Q15: rider first name)
    `🛵 Your order *${ref}* from *${shop}* is on the way! ${rider} is bringing it.\n\nYour delivery code is *${code}*. Give it to the rider only when you have your order.`,
  delivered: (ref: string, shop: string) => `✅ Your order *${ref}* from *${shop}* has been delivered. Enjoy!`, // S-W31
  newCode: (ref: string, code: string) => `Your new delivery code for order *${ref}* is *${code}*. The old code no longer works.`, // S-W30c
  moreTime: (ref: string, shop: string, time: string) => `⏱️ Your order *${ref}* from *${shop}* needs a little more time. New pickup time: about ${time}.`, // S-W36
  apology: (shop: string) => `Sorry for the wait. ${shop} is working on it.`, // S-W36
  trackPreparing: (ref: string, time: string) => `🍳 Order *${ref}* is being prepared. Ready at about ${time}.`,
  trackAccepted: (ref: string, n: number) => `🛵 Order *${ref}*: accepted ${n} minutes ago.`, // S-W32a
  trackPickedUp: (ref: string, n: number) => `🛵 Order *${ref}*: picked up ${n} minutes ago, on its way.`, // S-W32a
  trackDelivered: (ref: string, time: string) => `🛵 Order *${ref}*: delivered at ${time}.`, // S-W32a
  alreadyChatting: (shop: string) => `You're already chatting with *${shop}*. Send your message here.`, // S-W32b
  messageShop: (shop: string) => `Send your message for *${shop}* now. They'll reply here as soon as they can.`,
  thanks: '👍 Thanks!',
  checkIn: (shop: string) => `Your package from *${shop}* is still on its way. Want updates until it arrives?`, // S-W33
  checkInYes: "👍 We'll keep you updated.", // S-W33a
  checkInNo: "OK. We'll only tell you when it's delivered.",
  buttons: { track: 'Track', messageShop: 'Message shop', allGood: 'All good 👍', yes: 'Yes, keep me updated', noThanks: 'No thanks' },
} as const;

/** Owner ADD RIDER chat (S-W40 to S-W42). English, or the owner's bot language if set (r9.1 §3 Languages). */
export const OWNER_WA = {
  askName: "Let's add a delivery rider. What is their name? (Send *cancel* to stop.)", // S-W40
  pickShop: 'Which shop is this rider for?', // S-W40b
  askPhone: (name: string) => `What is ${name}'s WhatsApp number? Include the country code, e.g. +234 801 234 5678.`, // S-W41
  invalidPhone: "That doesn't look like a WhatsApp number. Send it with the country code, e.g. +234 801 234 5678.", // S-W41b
  duplicate: (number: string) => `${number} is already one of your riders.`, // S-W41c
  dailyLimit: "You've added the most riders allowed today. Try again tomorrow, or use your dashboard.", // S-W41d
  cancelled: 'OK, no rider added.', // S-W41e
  added: (name: string, link: string) => `✅ ${name} added. We've sent them an invite. They'll get your jobs after they accept. You can also forward this link: ${link}`, // S-W42
  done: (link: string) => `👍 All set. Manage riders in your dashboard: ${link}`, // S-W42
  buttons: { addAnother: 'Add another', done: 'Done', listButton: 'Choose' },
} as const;

/** WhatsApp template names (F73, F49). Each needs Meta approval before the switch goes on. */
export const DISPATCH_TEMPLATES = {
  invite: 'rider_invite', // S-W43: {{1}} rider name, {{2}} shop; quick replies Accept / No thanks / Stop all invites
  onTheWay: 'delivery_on_the_way', // S-W34: {{1}} ref, {{2}} shop, {{3}} rider first name, {{4}} code
  completed: 'delivery_completed', // S-W35: {{1}} ref, {{2}} shop
} as const;

/** F95: the first word of the name the shop gave the rider; never a surname or a number. */
export function riderFirstName(name: string | null | undefined): string {
  const first = (name ?? '').trim().split(/\s+/)[0] ?? '';
  return first && !/\d/.test(first) ? first : 'Your rider';
}

/**
 * WhatsApp cuts a button message body at 1,024 characters, which would drop the ready time, the shop phone and the
 * pickup code at the end of the job message. The English text is kept within JOB_BUDGET (leaving room for the
 * translated sentences). Order of giving up: the end of the note; then the pickup map link, then the drop-off map
 * link (it comes again with Picked up), each time keeping as much of the note as then fits; then the note, the end
 * of the item list and of each address.
 */
export const JOB_BUDGET = 880;
type JobArgs = Parameters<typeof RIDER_WA.job>[0];
const cut = (text: string, max: number) =>
  (Array.from(text).length <= max ? text : `${Array.from(text).slice(0, Math.max(0, max - 1)).join('').trimEnd()}…`);
const MIN_NOTE = 40;

/** The note cut to the room left (null when under MIN_NOTE characters would remain). */
function withNote(a: JobArgs, note: string | null, budget: number): JobArgs {
  const bare = { ...a, note: null };
  if (!note) return bare;
  let room = budget - RIDER_WA.job({ ...bare, note: '' }).length;
  while (room >= MIN_NOTE) {
    const next = { ...a, note: cut(note, room) };
    if (RIDER_WA.job(next).length <= budget) return next;
    room -= 10; // a cut by characters can still be long in UTF-16 (emoji); step down until it fits
  }
  return bare;
}

export function fitJob(input: JobArgs, budget = JOB_BUDGET): JobArgs {
  // Fixed caps first, so the budget always holds: first name 40, shop phone 20 (reviewers, #1344 P3-1), customer
  // phone 20 and order reference 40 (#1344 P3s, carried into M613).
  const args = { ...input, customer: cut(input.customer, 40), phone: cut(input.phone, 20), ref: cut(input.ref, 40),
    shopPhone: input.shopPhone ? cut(input.shopPhone, 20) : input.shopPhone };
  const fits = (a: JobArgs) => RIDER_WA.job(a).length <= budget;
  if (fits(args)) return args;
  for (const step of [args, { ...args, pickupMap: null }, { ...args, pickupMap: null, dropoffMap: null }]) {
    const a = withNote(step, args.note, budget);
    if (fits(a)) return a;
  }
  let a: JobArgs = { ...args, pickupMap: null, dropoffMap: null, note: null };
  const over = () => RIDER_WA.job(a).length - budget;
  if (over() > 0) a = { ...a, items: cut(a.items, Math.max(60, a.items.length - over())) };
  if (over() > 0) a = { ...a, pickup: cut(a.pickup, 150), dropoff: cut(a.dropoff, 150) };
  if (over() > 0) a = { ...a, items: cut(a.items, 60), shop: cut(a.shop, 60) };
  return a;
}

/** Picked up with the drop-off: the map link is left out when it would make the message too long. */
export function fitPickedUp(ref: string, dropoff: string, map: string | null, budget = JOB_BUDGET): { dropoff: string; map: string | null } {
  if (RIDER_WA.pickedUpTo(ref, dropoff, map).length <= budget) return { dropoff, map };
  const d = cut(dropoff, 300);
  return RIDER_WA.pickedUpTo(ref, d, map).length <= budget ? { dropoff: d, map } : { dropoff: d, map: null };
}

/**
 * S-MJ4 (F19-F23): the rider's jobs in three groups, each left out when empty; S-MJ5 when all are. Plain text,
 * below WhatsApp's 4,096 characters: at most 10 live jobs (riders_max_jobs_range, checked on Accept and Give) and
 * DELIVERED_CAP delivered lines, each field cut to 40 characters (S6).
 */
export function myJobsText(g: { toPickUp: Array<{ shop: string; ref: string; area: string | null }>;
  pickedUp: Array<{ shop: string; ref: string }>; delivered: Array<{ shop: string; ref: string }>; moreDelivered: number }): string {
  const W = RIDER_WA;
  const line = (parts: Array<string | null>) => `• ${parts.filter(Boolean).join(' · ')}`;
  const groups: string[] = [];
  if (g.toPickUp.length) groups.push([W.myJobsToPickUp, ...g.toPickUp.map(j => line([cut(j.shop, 40), cut(j.ref, 40), j.area ? cut(j.area, 40) : null]))].join('\n'));
  if (g.pickedUp.length) groups.push([W.myJobsPickedUp, ...g.pickedUp.map(j => line([cut(j.shop, 40), cut(j.ref, 40)]))].join('\n'));
  if (g.delivered.length) {
    groups.push([W.myJobsDelivered, ...g.delivered.map(j => line([cut(j.shop, 40), cut(j.ref, 40)])),
      ...(g.moreDelivered > 0 ? [W.myJobsMore(g.moreDelivered)] : [])].join('\n'));
  }
  return groups.length ? [W.myJobsTitle, ...groups].join('\n\n') : W.myJobsNone;
}
