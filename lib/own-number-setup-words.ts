/**
 * Own number, S4 part B: Owner-approved words for WhatsApp Setup, the connect page, Account settings and the
 * routes behind them (rows C8–C15, C23, D2–D21, D24, E8; approved 2026-12-01, answers 14 and 17, OQ4).
 * Browser-safe: no imports. `open` = the switch is on (see each caller). Off keeps today's words.
 */

/** Approved in S7b (row 6): an old route or waiting try that can no longer be finished here. */
export const CONTACT_SUPPORT = 'Please contact Waaiio support to do this.';

/** C8: the "Your WhatsApp number" card on WhatsApp Setup. Owner only. */
export const NUMBER_CARD = {
  title: 'Your WhatsApp number',
  sharedOff: "You're on Waaiio's shared number. Your own number is coming soon.",
  sharedOpen: "You're on Waaiio's shared number. You can connect your own.",
  connect: 'Connect my own number',
  own: (number: string) => `You're on your own number, ${number}.`,
  reconnect: 'Reconnect',
} as const;

/** S7 leave words W1–W9, Owner-approved as written 2026-12-08. {number} is the shop's own number. */
export const LEAVE_WORDS = {
  button: 'Leave',
  title: 'Stop using your own number?',
  what: (number: string) => `Your shop goes back to Waaiio’s shared WhatsApp number. Your link stays the same. Customers who use your Waaiio link reach you as normal. Customers who message ${number} directly get one short reply with your new Waaiio link, at most once a day, for 30 days. Receipts for payments already started will still be sent from it for 30 days. Card offers and open forms will end.`,
  broadcast: (n: number) => `${n} people in your broadcast won’t be messaged.`,
  meta: (number: string) => `${number} stays on your Meta account. After 30 days you can remove Waaiio there and use the number elsewhere.`,
  confirm: 'Leave my number',
  done: 'Your shop now uses Waaiio’s shared number.',
  transfers: (n: number) => `${n} bank transfers aren’t confirmed. Check your bank. You have 7 days to confirm or reject them in Waaiio.`,
  noShared: 'We can’t move you right now. Your number keeps working. Contact support.',
} as const;

/** C9: WhatsApp Setup, Bot Code and link lines. */
export function botCodeWords(open: boolean) {
  return {
    ownNumberCode: open ? "Customers don't need this code on your own number." : null,
    link: open
      ? 'This link stays the same even if your WhatsApp number changes.'
      : 'This link stays the same even if your connected WhatsApp number changes.',
  };
}

/** C10–C13: Account settings, WhatsApp Number. */
export function accountNumberWords(open: boolean) {
  return {
    shared: open
      ? "You're on Waaiio's shared number. Customers reach you with your link or bot code."
      : 'Using the shared platform number. Customers reach your business by texting your bot code.',
    /** C11: off shows this instead of the connect link. */
    comingSoon: 'Your own number is coming soon.',
    connect: 'Connect your own WhatsApp number',
    change: open
      ? "You can change your number or go back to Waaiio's shared number. Your link and business records stay the same. Old WhatsApp chats don't move."
      : 'Changing to a new number is coming soon. Your permanent business link and business records stay the same; old WhatsApp chat history does not transfer.',
    /** C13, both states. */
    setup: 'WhatsApp Setup',
  };
}

/** C23: catalog sync, own number row present but without a usable key or account. */
export function catalogNeedsOwnNumber(open: boolean): string {
  return open
    ? 'Syncing your catalog needs your own WhatsApp number. If you already have one, choose Reconnect in WhatsApp Setup.'
    : "Syncing your catalog needs your own WhatsApp number. That's coming soon.";
}

/** E8: the shop link points at a row that is gone. */
export function linkChannelGone(open: boolean): string {
  return open ? "This business's WhatsApp isn't available right now." : 'The assigned WhatsApp channel is no longer available.';
}

/** C15: the old disconnect and step-up routes, when the authenticator is not set up. */
export function oldStepUpRefusal(open: boolean, which: 'disconnect' | 'prepare'): string {
  if (open) return CONTACT_SUPPORT;
  return which === 'disconnect'
    ? 'Two-factor authentication is required to disconnect your WhatsApp number.'
    : 'Two-factor authentication is required for this operation. Please enable 2FA in your account settings first.';
}

/** D8 and D11: Facebook sign-in answers (discover route and the connect page). */
export function facebookWords(open: boolean) {
  return {
    noAccount: open ? "We couldn't find a WhatsApp account. Please connect with Facebook again." : null,
    exchangeFailed: open ? 'Something went wrong. Please connect with Facebook again.' : 'Failed to exchange Facebook authorization code. Please reconnect with Meta.',
    wrongApp: open ? 'Something went wrong. Please connect with Facebook again.' : 'Meta authorization does not match this application. Please reconnect.',
    expired: open ? 'Something went wrong. Please connect with Facebook again.' : 'Meta authorization expired. Please reconnect.',
  };
}

/** D12–D13: choosing the account and number after Facebook. */
export function selectionWords(open: boolean) {
  return {
    title: 'Choose the number for this business',
    intro: open
      ? "Your WhatsApp account stays yours, and Meta bills you for messages. Connecting it doesn't move it to Waaiio."
      : 'Meta manages your WhatsApp account and billing settings. Connecting it to Waaiio does not move it into Waaiio’s account or change who pays Meta.',
    noNumbers: open
      ? "We can't see a number on this account. Cancel, connect with Facebook again, and add or share one."
      : 'No numbers were shared for this account. Cancel and reconnect with Meta to add or share a number.',
  };
}

/** D13: the account label; open shows the id only when two accounts share a name. */
export function accountLabel(open: boolean, account: { waba_id: string; waba_name: string }, all: { waba_name: string }[]): string {
  if (open && all.filter(other => other.waba_name === account.waba_name).length < 2) return account.waba_name;
  return `${account.waba_name} (${account.waba_id})`;
}

/** D2–D24: the connect page. */
export function connectWords(open: boolean) {
  return {
    title: open ? 'Connect your own number' : 'Connect Your WhatsApp Number',
    subtitle: open ? 'Customers will message your shop on its own WhatsApp number.' : 'Get your own dedicated WhatsApp number for your bot.',
    steps: [
      'Connect your number through Facebook',
      open ? 'Meta links your number to Waaiio. It stays on your Meta account.' : 'Your number gets connected to Waaiio\'s WhatsApp platform',
      open ? 'Customers message your number and your bot replies' : 'Customers message your number directly — your bot handles everything',
    ],
    /** D5 (with the OQ4 email line first), D24. */
    needs: [
      ...(open ? ['An email you confirm with a code we send.'] : []),
      'A new SIM with a number that has never had WhatsApp. You can’t use the WhatsApp app on this number.',
      'A Facebook business account.',
      'A card on your Meta account. Meta bills you for WhatsApp messages. Waaiio charges no WhatsApp message fee.',
      'A display name that matches your business name. Meta reviews it.',
      ...(open ? [
        'Your Waaiio plan and transaction fees still apply. WhatsApp alerts Waaiio sends you, and SMS, are charged as before.',
        'Keep a phone you use as your business phone, not this number.',
      ] : []),
    ],
    newNumber: open
      ? "Use a new number that has never had WhatsApp, for example a new SIM. A number that already has WhatsApp or WhatsApp Business won't connect."
      : 'Use a brand-new number that has never had WhatsApp — for example a new SIM. This is the only way we support. A number that already has WhatsApp or WhatsApp Business on it will not connect.',
    facebookTitle: open ? 'Connect with Facebook' : 'Connect via Facebook',
    facebookSubtitle: open ? "Sign in to Facebook and follow Meta's steps." : 'Connect your own number using Meta Embedded Signup.',
    /** Owner-approved 2026-12-10 (S9): Meta's window has no "Return to Waaiio" button, so the page says what ends it. */
    finishHint: "When Facebook shows Finish, press it. The window will close and you'll come back here to choose your number.",
    noAccount: facebookWords(open).noAccount ?? 'No WhatsApp Business Account found.',
    sdkFailed: open ? "Facebook didn't load. Check your connection and try again." : 'Meta could not load. Check your browser connection or continue with the shared number.',
    notConfigured: open ? 'Something went wrong. Please try again.' : 'Meta connection is not configured for this environment. You can still use the shared number.',
    notConfiguredNote: open ? 'Something went wrong. Please try again.' : 'Meta connection is not configured yet. You can continue with the shared number.',
    loadingFacebook: open ? 'Loading Facebook...' : 'Loading Facebook SDK...',
    // Connected number (D14–D17)
    existing: open ? 'Your shop uses its own WhatsApp number.' : 'Your business has a dedicated WhatsApp number.',
    connection: (method: string | null | undefined) => {
      if (open && method === 'embedded_signup') return 'Facebook';
      if (open && method === 'waaiio_hosted') return 'Set up by Waaiio';
      return method?.replace(/_/g, ' ') || 'Direct';
    },
    verifying: open ? 'Meta is reviewing your display name.' : 'Your number is pending verification. Meta is reviewing your display name. This typically takes a few minutes to 24 hours.',
    candidate: open ? 'A new number is being connected' : 'New WhatsApp connection in progress',
    // Connected (D19–D21)
    successTitle: open ? 'Your number is connected' : 'WhatsApp Connected!',
    successNumber: open ? 'Your shop now uses' : 'Your bot is now running on',
    successLink: (link: string) => open
      ? `Your link and QR code stay the same: ${link}. Share the link, not the number: it keeps working if your number changes.`
      : 'Customers can message this number to interact with your bot.',
    nameTitle: open ? 'Display name' : 'Display Name Review',
    nameText: open
      ? 'Meta reviews your display name. Until then, customers may see your phone number.'
      : 'Meta will review your display name. Until approved, your number will show as a phone number in chats. This usually takes a few minutes but can take up to 24 hours.',
    settingsLabel: open ? 'WhatsApp Setup' : 'WhatsApp Settings',
    settingsHref: open ? '/dashboard/whatsapp' : '/dashboard/settings',
  };
}

/** I5 (Owner Q2 B): who answers "Need help connecting your number?". Nigeria: the Nigeria line; everyone else the US line. */
export function connectHelpLink(countryCode: string | null | undefined): string {
  const number = countryCode?.toUpperCase() === 'NG' ? '2349066270361' : '15712746425';
  return `https://wa.me/${number}?text=Hi%2C%20I%20need%20help%20connecting%20my%20WhatsApp%20number%20to%20Waaiio`;
}

/** S7c, change of number. The change screens use the approved S8 words (NumberChangeProof) and the S7b code words.
 * The button: Owner-approved 2026-12-08 (choice B), on "Your WhatsApp number" and the connect page. */
export const CHANGE_WORDS = {
  button: 'Use a different number',
} as const;

/** Reconnect (repair) when Facebook's new sign-in does not hold the shop's WhatsApp account at all (J4, S9 staging
 * 2026-12-10: after the Waaiio app was removed inside Meta). Owner decision 2026-12-10 ("Say what to pick"). */
export const REPAIR_WORDS = {
  accountNotShared: "Facebook didn't share your shop's WhatsApp account. Tap Reconnect and, in Facebook, choose the account that holds your number.",
} as const;

/** Connect again after leaving: the line above the emailed-code box (S7b code words) on the connect page.
 * Owner decision 2026-12-10 (option A): the owner knows why the code is asked for and what comes next. */
export const CONNECT_AGAIN_WORDS = {
  code: 'To connect your number again, we’ll email you a code.',
} as const;
