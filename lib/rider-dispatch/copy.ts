/**
 * Rider dispatch step 1, slice B: shop-facing English text (requirements r9.1 §3 "Proposed wording").
 * S-W1 to S-W7b were approved by the Owner with Q17 (2026-12-08). Every text marked NEW was sent to the
 * coordinator for approval before this PR could be reviewed; none of it reaches riders or customers.
 */
export const RIDER_COPY = {
  title: 'Delivery riders', // S-W1
  nameLabel: "Rider's name", // S-W2
  phoneLabel: "Rider's WhatsApp number (with country code)", // S-W2
  addButton: 'Add rider', // S-W2
  added: (name: string) => // S-W3 (Q28 = A, so the ID sentence is included); "sending now" wording, Owner option A 2026-12-10
    `Rider added. We're sending ${name} an invite on WhatsApp now. If it doesn't arrive, use Copy link or Share below. They'll get your delivery jobs only after they accept and go on duty. Waaiio doesn't check riders' ID, and job messages stay on the rider's phone after delivery, so add only riders you trust.`,
  duplicate: 'This number is already one of your riders.', // S-W4
  invalidPhone: 'Enter a WhatsApp number with country code, for example +234 801 234 5678.', // S-W4b
  dailyLimit: "You've sent the most invites allowed today. Try again tomorrow.", // S-W4c
  undelivered: (name: string, link: string) => `We couldn't deliver the invite to ${name}. Send them this link instead: ${link}`, // S-W4d
  saidNo: (name: string, link: string) => `${name} said no to joining your riders. They can still join by sending your rider link: ${link}`, // S-W4f
  reinvited: (name: string) => `Sending the invite again to ${name}.`, // S-W4e (Owner option A 2026-12-10)
  reinviteAgain: (name: string, left: number) => `You can re-invite ${name} again ${left > 0 ? 'tomorrow' : 'no more times'}.`, // S-W4e
  // S-W5 chips and buttons
  chipInvited: (date: string) => `Invited ${date}`,
  chipExpired: 'Invite expired',
  chipDeclined: 'Declined',
  chipLeft: 'Left your riders',
  chipOnDuty: (time: string) => `On duty since ${time}`,
  chipOffDuty: 'Off duty',
  chipPaused: 'Paused',
  chipOnJob: (ref: string) => `On a job: ${ref}`,
  chipOnJobs: (refs: string[]) => `On jobs: ${refs.join(', ')}`, // F26 (Owner-approved 2026-12-10)
  reinvite: 'Re-invite',
  pause: 'Pause',
  resume: 'Resume',
  remove: 'Remove',
  // S-W6 order panel
  searching: 'Looking for a rider…',
  sent: 'Sent to your riders',
  accepted: (name: string, time: string) => `${name} accepted at ${time}`,
  outForDelivery: (name: string) => `Out for delivery with ${name}`,
  deliveredBy: (name: string, time: string) => `Delivered by ${name} at ${time}`,
  noRider: 'No rider took this order. Deliver it yourself or send it again.',
  messagingPaused: 'Messaging is paused for your shop. Handle deliveries yourself for now.',
  sendAgain: 'Send to riders again',
  giveTo: 'Give to a rider',
  markDelivered: 'Mark delivered',
  stopDispatch: 'Stop dispatch',
  newCode: 'Make a new code',
  deliveryCode: (code: string) => `Delivery code: ${code}`,
  needsYou: 'Order needs you', // S-W20c (dashboard)
  needsYouDetail: (ref: string, rider: string, why: 'paused' | 'removed' | 'left') => // S-W20c
    `⚠️ Order ${ref} needs you: ${rider} ${why === 'paused' ? 'was paused' : why === 'removed' ? 'was removed' : 'left your riders'} while carrying it. Give it to another rider or deliver it yourself.`,
  pickupLocked: (ref: string, rider: string) => // S-W20d
    `⚠️ 5 wrong pickup codes for order ${ref}. If this isn't your rider ${rider}, tap *Wrong person* to send the job again, or *Give to a rider*.`,
  codeLocked: (ref: string) => // S-W20b
    `⚠️ Too many wrong delivery codes for order ${ref}. Check with the customer and tap *Mark delivered* in your dashboard.`,
  readyAt: (time: string) => `Ready at ${time}`, // S-W6c
  ridersCalledAt: (time: string) => `Riders will be called at ${time}`, // S-W6c
  riderWaited: (n: number) => `Rider waited ${n} min`, // S-W6c
  runningLate: 'Running late', // S-W6c
  readyForPickup: 'Ready for pickup', // S-W6c
  needMoreTime: 'Need more time', // S-W6c
  plusMinutes: (n: number) => `+${n} min`, // S-W23
  // S-W7 / S-W7b settings
  dispatchSetting: 'Send paid delivery orders to my riders on WhatsApp when I mark them Ready',
  prepLabel: 'Usual time to get an order ready',
  prepNotSet: 'Not set',
  prepNow: 'Ready right away',
  prepMinutes: (n: number) => `${n} minutes`,
  leadLabel: (n: number) => `Call riders ${n} minutes before the order is ready`,
  settingsHelp: "Riders get the job when it's nearly ready. Tap Ready for pickup to call them sooner.",
  // S-W76 / S-W77 / F99 (r9, D19 and Q37)
  riderLine: (rider: string) => `Rider: ${rider}. Check the name, then type the code the rider shows you.`,
  pickupCodeLabel: "Rider's pickup code",
  handOver: 'Hand over',
  wrongPerson: 'Wrong person',
  wrongCode: (n: number) => `That pickup code isn't right. ${n} tries left.`,
  handedTo: (rider: string) => `✅ Handed to ${rider}.`,
  handedBy: (who: string, role: string, time: string) => `Handed over by ${who} (${role}) at ${time}`,
  handedByYou: (time: string) => `Handed over by you at ${time}`,
  // S-W78 / S-W79 / S-W79b / Team note
  grantSwitch: 'Can hand over orders to riders',
  grantHelp: "They can enter a rider's pickup code to hand over an order. They can't see customer details or change orders.",
  grantNotActive: (name: string, email: string) => `Not active yet: ${name} must sign in with ${email}.`,
  wrongEmail: (shop: string, maskedEmail: string) => `Sign in with the email ${shop} invited (${maskedEmail}) to hand over orders.`,
  noRight: (shop: string) => `You don't have permission to hand over orders for ${shop}. Ask the owner to turn it on in Team.`,
  // NEW texts 1–9: Owner approved as written, 2026-12-08
  panelHeading: 'Delivery',
  jobChanged: 'This order changed. Reload the page and try again.',
  giveRefused: "This rider can't take this order right now.",
  giveLimit: "You've given this order out 5 times. Deliver it yourself or tap Stop dispatch.",
  handoverTitle: 'Hand over orders',
  chooseShop: 'Choose a shop',
  noJobs: 'No orders are waiting for a rider.',
  memberLocked: 'Too many wrong codes. Ask the owner to check this order.',
  handoverLink: 'Hand-over page: waaiio.com/handover',
  copyLink: 'Copy link',
  copied: 'Copied', // Owner 2026-12-10 ("allow copy link for rider and share button")
  share: 'Share',
  saved: 'Saved.',
  planNeeded: 'Upgrade your plan to add riders.',
  items: (n: number) => `${n} ${n === 1 ? 'item' : 'items'}`,
  failed: 'Something went wrong. Please try again.',
} as const;

// Time shown in the shop's zone when it is a valid IANA name (F78), else the browser's.
export function shopTime(iso: string | null | undefined, timeZone?: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  try {
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', ...(timeZone ? { timeZone } : {}) });
  } catch {
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
}
