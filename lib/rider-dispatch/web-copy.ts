/**
 * Rider dispatch slice D: the rider web page's words, the approved English wording of requirements r9.1 §3
 * (S-W47, S-W49–S-W50, S-W60–S-W75; Owner Q17, 2026-12-08). English only in this slice: the pcm, yo and ig
 * page text is not built yet (see the PR's acceptance ledger).
 */
export const RIDER_WEB = {
  title: 'Rider sign-in', // S-W60
  numberLabel: 'Your WhatsApp number', // S-W61
  numberPlaceholder: '+234 801 234 5678',
  continue: 'Continue',
  numberInvalid: 'Enter a WhatsApp number with country code.', // S-W61b
  sendCode: 'Send this code to Waaiio on WhatsApp, then tap *Yes* there.', // S-W62
  yourCode: (code: string) => `Your code: ${code}`,
  checkPhrase: (phrase: string) => `Check phrase: ${phrase}`,
  openWhatsApp: 'Open WhatsApp',
  waiting: 'Waiting for you to tap Yes in WhatsApp…',
  expiresIn: (m: number) => `Code expires in ${m} minutes.`,
  expired: 'This code has expired. Start again.', // S-W63
  tooMany: 'Too many tries. Please wait an hour and try again.', // S-W64 (the database's hourly limits)
  // W1–W3: Owner-approved 2026-12-10 (rider web hardening), English; pcm/yo/ig come with the wording item.
  slowDown: 'Too many tries. Please wait a minute and try again.', // W3: the route's per-minute limit
  refreshFailed: "Couldn't refresh. We'll try again in a moment.", // W1: a background read failed
  tapFailed: "That didn't go through. Please try again.", // W2: a tap refused (busy, unavailable, offline)
  cancelled: 'Sign-in was cancelled in WhatsApp.', // S-W65
  startAgain: 'Start again',
  signedInAs: (last4: string) => `Signed in as …${last4}`, // S-W66
  signOut: 'Sign out',
  signedOut: "You've been signed out.", // S-W67
  sessionEnded: 'Your session has ended. Sign in again.', // S-W68
  sections: { invites: 'Invites', shops: 'My shops', offers: 'New jobs', jobs: 'My jobs' }, // S-W69; "My jobs" (F22, M613)
  // Rider multi-job (F3, F22, F23; Owner-approved wording 2026-12-10).
  jobsAtOnce: 'Jobs at once',
  jobsAtOnceRow: (n: number) => `${n} ${n === 1 ? 'job' : 'jobs'}`,
  maxJobsSaved: (n: number) => (n === 1 ? "✅ Saved. You'll get one job at a time." : `✅ Saved. You can hold up to ${n} jobs at once.`), // S-MJ2
  maxJobsHint: 'Send *Max jobs* to carry more than one job.', // Q8 hint
  groups: { toPickUp: 'To pick up', pickedUp: 'Picked up', deliveredToday: 'Delivered today' },
  more: (n: number) => `+${n} more`,
  noJobs: 'You have no jobs right now.', // S-MJ5
  empty: { // S-W70
    invites: 'No invites right now.',
    shops: "You're not a rider for any shop yet. Ask a shop to invite you.",
    offDuty: "You're off duty. Go on duty to get jobs.",
    offers: "No new jobs right now. We'll send them to your WhatsApp too.",
  },
  shopStatus: { on: 'On duty', off: 'Off duty', paused: 'Paused by shop' }, // S-W71
  buttons: {
    onDuty: 'On duty', offDuty: 'Off duty', leave: 'Leave', accept: 'Accept', noThanks: 'No thanks',
    stopInvites: 'Stop all invites', cantTake: "Can't take it", showCode: 'Show pickup code', delivered: 'Delivered',
    confirmDelivery: 'Confirm delivery', yesLeave: 'Yes, leave', no: 'No',
  },
  leaveAsk: (shop: string) => `Stop being a rider for ${shop}? You won't get their jobs any more.`, // S-W51
  // S-W72 with pickup → drop-off areas (Owner 2026-12-10, web mirrors WhatsApp). A missing area is left out.
  // M614 (W9, Owner-approved 2026-12-11): size and weight after the item count, each left out when unknown.
  offerLine: (shop: string, pickupArea: string | null, dropoffArea: string | null, items: number, ref: string, pkg: string | null = null) =>
    [shop, pickupArea && dropoffArea ? `${pickupArea} → ${dropoffArea}` : dropoffArea ? `→ ${dropoffArea}` : pickupArea,
      `${items} items`, pkg, ref].filter(Boolean).join(' · '),
  openMap: 'Open map', // map link text (Owner 2026-12-10)
  note: (note: string) => `📝 Note: ${note}`, // same as the WhatsApp job line (Owner 2026-12-10)
  pickupCode: (code: string) => `Your pickup code: ${code}. Show it to the shop.`, // S-W75
  readyNow: '⏰ Ready now',
  readyAt: (time: string) => `⏰ Ready at ${time}`,
  codeLabel: "Enter the customer's 4-digit delivery code", // S-W73
  // F17: every message about one job names its order.
  codeWrong: (ref: string, left: number) => `That code isn't right for order ${ref}. ${left} tries left.`, // S-W49
  codeLocked: (ref: string, shop: string) => `Too many wrong codes for order ${ref}. ${shop} will confirm this delivery.`, // S-W50
  codeTimeUp: (ref: string) => `The code time for order ${ref} ran out. Tap *Delivered* again when you're with the customer.`, // S-W49b
  taken: 'This order has already been taken.', // S-W74 / S-W11a
  closed: 'This job is closed.', // S-W74 / S-W11b
  // S-MJ3 (replaces S-W11e on the web too).
  full: (held: number, max: number) =>
    `You have ${held} ${held === 1 ? 'job' : 'jobs'} and your limit is ${max}. Finish one first, or send *Max jobs* to change it.`,
  alreadyAccepted: 'You already accepted this job.', // S-W11d
  keepJob: (ref: string) => `You still have job ${ref}. Please finish it.`, // S-W17b
  keepJobs: (refs: string[]) => `You still have jobs ${refs.join(', ')}. Please finish them.`, // S-W17b, several (F18)
  inviteExpired: 'This invite is for a different number or has expired. Ask the shop to invite you again.', // S-W46
  needWhatsApp: (shop: string, link: string) => `To get jobs from ${shop}, send *On duty* on WhatsApp first: ${link}`, // S-W47
} as const;
