import type { BroadcastKind } from './registry';

/**
 * Ready-made broadcast messages (#1641 F20–F22). Fixed text, no AI call and
 * nothing counted. Blanks in [brackets] must be filled before Send works.
 * The wording here is Owner-approved word for word; do not change it without
 * a new approval.
 */
export type ReadyMadeAudience = 'sellers' | 'all';

export interface ReadyMadeGroup {
  id: string;
  title: string;
  kind: BroadcastKind;
  audience: ReadyMadeAudience;
  messages: readonly string[];
}

/** Categories that do not sell: sale, new-item and back-in-stock messages are hidden for them. */
export const NON_SELLING_CATEGORIES: readonly string[] = ['church', 'mosque', 'ngo', 'crowdfunding_org'];

export const READY_MADE_GROUPS: readonly ReadyMadeGroup[] = [
  { id: 'sale', title: 'Sale or offer', kind: 'promo', audience: 'sellers', messages: [
    'Good news: [offer] on [item], until [date].',
    'This weekend only: [offer]. It ends on [date] at [time].',
    'A small thank-you to our customers: [offer] on [item] until [date].',
  ] },
  { id: 'new_item', title: 'New item', kind: 'promo', audience: 'sellers', messages: [
    'Something new has arrived: [item]. Be one of the first to try it.',
    "We've just added [item]. It's available from [date].",
    'Introducing [item], now part of what we offer.',
  ] },
  { id: 'back_in_stock', title: 'Back in stock', kind: 'update', audience: 'sellers', messages: [
    'Good news: [item] is back in stock, while it lasts.',
    "You asked, and it's back: [item] is available again from today.",
    '[item] is available again. Quantities are limited, so come early.',
  ] },
  { id: 'reminder', title: 'Reminder', kind: 'reminder', audience: 'all', messages: [
    'Just a reminder: [item] is on [date] at [time].',
    'If you have an appointment on [date], please arrive by [time].',
    'A quick reminder that [offer] ends on [date].',
  ] },
  { id: 'holiday', title: 'Holiday greeting with opening hours', kind: 'update', audience: 'all', messages: [
    "Happy holidays from all of us! Over the holiday we're open on [date] from [time].",
    "Season's greetings! Please note our holiday hours: [date], [time].",
    "Wishing you and your family a joyful season. We're closed on [date] and back from [date] at [time].",
  ] },
  { id: 'event', title: 'Event announcement', kind: 'event', audience: 'all', messages: [
    '[item] is on [date] at [time]. Everyone is welcome.',
    'Save the date: [item], [date] from [time]. Bring a friend!',
    'Join us for [item] on [date] at [time]. Spaces are limited.',
  ] },
  { id: 'update', title: 'Thank-you or update', kind: 'update', audience: 'all', messages: [
    'From [date], our opening hours change to [time].',
    "We're taking a short break and will be closed on [date]. We'll be back from [date] at [time].",
    'Thanks to everyone who came to [item]. We loved seeing you there!',
  ] },
];

/** The groups shown for a message kind and shop category. */
export function readyMadeFor(kind: BroadcastKind, category: string | null | undefined): ReadyMadeGroup[] {
  const sells = !NON_SELLING_CATEGORIES.includes(String(category ?? ''));
  return READY_MADE_GROUPS.filter(group => group.kind === kind && (group.audience === 'all' || sells));
}
