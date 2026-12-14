/**
 * Rider messages on Waaiio's number (WD-F46, WD-F56). W-D60, W-D61, W-D62 and W-D69 are the Owner-approved
 * requirement texts (r3.1 §6); every other string here was sent to the coordinator for the Owner's OK before this
 * PR was pushed. Button titles are at most 20 characters (WhatsApp).
 */

export const RIDER_JOIN = /^\s*rider\s+join\s*$/i;
export const RIDER_BANK = /^\s*bank\s*$/i;
export const RIDER_CANCEL = /^\s*(cancel|exit|quit|stop sign ?up)\s*$/i;
export const YES = /^\s*yes\s*$/i;
export const NO = /^\s*no\s*$/i;

export const RIDER_COPY = {
  // Approved (W-D60): the first prompt.
  welcome: "Welcome to Waaiio riders. Let's sign you up. What's your full name?",
  // Approved (W-D61).
  submitted: (name: string) => `Thanks, ${name}. We're checking your details. We'll message you when you're approved.`,
  // Owner-approved 2026-12-14 (replaces W-D62): going on duty and pool jobs are not built yet, so no 'On duty' step.
  approved: "You're approved ✅ We'll message you here when Waaiio deliveries start in your area. Save this number so you don't miss it.",
  // Approved (W-D69).
  bankConfirm: (bank: string, last4: string) =>
    `You asked to change your payout account to ${bank} ••••${last4}. Reply YES to confirm. If this wasn't you, reply NO.`,

  // ── New wording (sent to the coordinator) ──
  resume: "Welcome back. Let's carry on with your sign-up. Reply CANCEL at any time to stop.",
  fullName: "What's your full name, exactly as it is on your ID?",
  nameInvalid: 'Please send your first name and surname, as on your ID.',
  dateOfBirth: "What's your date of birth? For example 25/12/1995.",
  dateInvalid: 'Please send your date of birth like this: 25/12/1995.',
  tooYoung: (age: number) => `Sorry, Waaiio riders must be ${age} or older.`,
  city: 'Which city will you ride in?',
  noCity: "Sorry, Waaiio Delivery isn't taking riders in any city yet.",
  vehicle: 'What do you ride?',
  plate: "What's your plate number?",
  plateInvalid: 'Please send the plate number as it is on the plate, for example LSR 123 AB.',
  idType: 'Which ID will you use?',
  idNumber: (label: string) => `What's your ${label} number?`,
  idNumberInvalid: (label: string) => `That doesn't look like a ${label} number. Please check it and send it again.`,
  ninNumber: "What's your NIN? It has 11 digits.",
  photo: (what: string) => `Please send a clear photo of ${what}.`,
  photoNeeded: (what: string) => `Please send a photo of ${what}, not a message.`,
  photoBad: 'That file is not a clear JPEG or PNG photo of 5 MB or less. Please send it again as a photo.',
  photoFailed: "We couldn't save that photo. Please send it again.",
  holdsCard: (card: string) => `Do you have a ${card} card?`,
  bankName: 'Which bank should we pay you into? Send the bank name, for example Access Bank.',
  bankUnknown: "We couldn't find that bank. Please send the bank's name again.",
  bankPick: 'Which one is your bank?',
  accountNumber: "What's your 10-digit account number?",
  accountInvalid: 'Please send the 10-digit account number.',
  accountNotFound: "We couldn't find that account. Please check the bank and number and send the number again.",
  bankUnavailable: "We can't check bank accounts right now. Please try again in a few minutes.",
  emergencyName: 'Who should we contact in an emergency? Send their name.',
  emergencyPhone: "What's their phone number, with the country code? For example 2348012345678.",
  emergencyPhoneInvalid: 'Please send a phone number with the country code, for example 2348012345678. It must not be your own number.',
  orientationIntro: 'Almost done. Here are 5 quick questions about how Waaiio deliveries work.',
  orientationRetry: (score: number) => `You got ${score} of 5. Let's go through them again.`,
  orientationPassed: 'All 5 right. Well done.',
  terms: 'Please read the Waaiio rider terms:',
  termsAgree: 'Do you agree to the Waaiio rider terms?',
  termsDeclined: "You can't ride with Waaiio without agreeing to the terms. Reply RIDER JOIN when you're ready.",
  cancelled: "Your sign-up has stopped. Reply RIDER JOIN if you want to start again.",
  stillChecking: "We're still checking your details. We'll message you when you're approved.",
  moreInfo: (reason: string) => `We need a little more before we can approve you: ${reason}`,
  // NEW: sent by the desk's Ask for more (the rider may not be in a conversation).
  moreInfoNotice: (reason: string) => `We need a little more before we can approve you: ${reason}\nReply RIDER JOIN to continue.`,
  alreadyRider: "You're already a Waaiio rider.",
  notAccepted: "Sorry, you can't sign up as a Waaiio rider.",
  closed: "Sorry, Waaiio Delivery isn't taking riders right now.",
  // Bank change (WD-F56)
  bankChangeLocked: 'For your safety, payout account changes are locked for 7 days after a phone number change.',
  bankChangeMismatch: "That account's name doesn't match the name on your ID, so we can't use it.",
  bankChangeSame: "That's already your payout account.",
  bankChangeWaiting: "Thanks. A Waaiio admin will check the change. We'll message you when it's done.",
  bankChangeCancelled: "OK, we haven't changed your payout account.",
  bankChangeExpired: 'That request has expired. Send BANK to start again.',
  bankChangeApproved: (bank: string, last4: string, hours: number) =>
    `Your payout account change to ${bank} ••••${last4} is approved. For your safety, pay goes there after ${hours} hours.`,
  bankChangeRejected: "Your payout account change wasn't approved. Your pay still goes to your current account.",
  rejected: (reason: string) => `Sorry, your Waaiio rider sign-up wasn't approved: ${reason}`,
  // Owner-approved error line: any failure while answering a rider message (never handed on to the shop bot).
  error: 'Something went wrong. Please try again.',
  // NEW (PR #1318 review, sent to the coordinator): the rider's YES to an account the desk entered.
  deskBankConfirm: (bank: string, last4: string) => `Waaiio staff added ${bank} ••••${last4} as your payout account. Is this your account?`,
  deskBankRefused: "OK, we won't use that account.",
} as const;

/** WhatsApp button ids start with this, so nothing else answers them. */
export const BTN = 'wdr:';

export const VEHICLE_BUTTONS = [
  { id: `${BTN}vehicle:bike`, title: 'Bike' },
  { id: `${BTN}vehicle:tricycle`, title: 'Tricycle (keke)' },
  { id: `${BTN}vehicle:car`, title: 'Car' },
];
export const ID_BUTTONS = [
  { id: `${BTN}id:nin`, title: 'NIN' },
  { id: `${BTN}id:voters_card`, title: "Voter's card" },
  { id: `${BTN}id:drivers_licence`, title: "Driver's licence" },
];
export const ID_LABELS = { nin: 'NIN', voters_card: "voter's card", drivers_licence: "driver's licence" } as const;
export const YES_NO_BUTTONS = (field: string) => [
  { id: `${BTN}${field}:yes`, title: 'Yes' },
  { id: `${BTN}${field}:no`, title: 'No' },
];
export const TERMS_BUTTONS = [
  { id: `${BTN}terms:agree`, title: 'I agree' },
  { id: `${BTN}terms:cancel`, title: 'Cancel' },
];

/** What each document photo is called in the prompt (photo(...)). */
export const DOCUMENT_PROMPTS: Record<string, string> = {
  id_photo: 'your ID (the side with your photo)',
  nin_photo: 'your NIN slip or NIN card',
  selfie: 'your face (a selfie), in good light',
  licence: "your rider's or driver's licence",
  vehicle_licence: 'your vehicle licence',
  proof_of_ownership: "your proof of ownership, or the owner's letter allowing you to ride it",
  roadworthiness: 'your roadworthiness certificate',
  insurance: 'your third-party insurance certificate',
  lasrra: 'your LASRRA card',
  lasdri: 'your LASDRI card',
};

/**
 * The remote orientation (WD-F46): codes, no cash, prohibited items, safety. `answer` is the index of the right
 * button. All five right passes.
 */
export const ORIENTATION: Array<{ q: string; options: string[]; answer: number }> = [
  { q: '1/5 Before you mark an order delivered, what do you need from the customer?', options: ["Customer's code", 'A photo', 'Nothing'], answer: 0 },
  { q: '2/5 A customer wants to pay you cash for the order. What do you do?', options: ['Take the cash', 'Say no to cash', 'Ask the shop'], answer: 1 },
  { q: '3/5 A parcel holds weapons, drugs or other banned items. What do you do?', options: ['Deliver it', 'Refuse, tell Waaiio', 'Leave it at gate'], answer: 1 },
  { q: '4/5 Do you need a helmet on a short trip?', options: ['No', 'Yes, always'], answer: 1 },
  { q: "5/5 You can't reach the customer at the door. What do you do with the goods?", options: ['Keep them', 'Back to the shop', 'Give a neighbour'], answer: 1 },
];
