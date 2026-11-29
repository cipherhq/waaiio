import { expect } from 'vitest';
import { fireEvent } from '@testing-library/react';
import { truncTitle } from '@/lib/bot/utils/truncate';

export const SHORT = 'Jollof Rice';
export const AT = 'Sun Special: Jollof Rice';
export const LONG = 'Sunday Special: Jollof Rice & Chicken';
export const FITS = (n: number) => `${n} / 24 — fits in WhatsApp lists`;
/** The booking-service and table lists cut hard: name.slice(0, 23) + '…'. */
export const OVER_HARD = `37 / 24 — WhatsApp will show "${LONG.slice(0, 23)}…". Shorten to fit.`;
export const OVER_WORD = `37 / 24 — WhatsApp will show "${truncTitle(LONG, 24)}". Shorten to fit.`;

/** Types each name into the input and checks the hint the input points to. */
export function expectHintFollows(input: HTMLElement, over = OVER_WORD) {
  const hint = () => document.getElementById(input.getAttribute('aria-describedby')!)!;
  expect(hint()).toBeTruthy();
  expect(hint().getAttribute('aria-live')).toBe('polite');
  fireEvent.change(input, { target: { value: SHORT } });
  expect(hint().textContent).toBe(FITS(11));
  fireEvent.change(input, { target: { value: AT } });
  expect(AT.length).toBe(24);
  expect(hint().textContent).toBe(FITS(24));
  fireEvent.change(input, { target: { value: LONG } });
  expect(hint().textContent).toBe(over);
  expect(hint().className).toContain('text-amber-700');
  expect(hint().className).toContain('dark:text-amber-400');
}

