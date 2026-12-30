/**
 * Synthetic customer phones for the live app robot (#1666 r5 F12; #1665 r6 S4). The whole
 * fictional NANP range +1 202 555 0100–0199 is never assignable; the conversation tester owns
 * 0100–0189 and the live robot owns 0190–0199, so the two robots' customers never collide.
 * #1665's staging capture switch catches sends to these numbers instead of calling Meta.
 */
import { randomInt } from 'node:crypto';

export const ROBOT_PHONE_PREFIX = '+1202555';
export const ROBOT_PHONE_FIRST = 190;
export const ROBOT_PHONE_LAST = 199;

/** True only for +1 202 555 0190 to 0199 written exactly in E.164. */
export function isRobotPhone(phone: string): boolean {
  const m = /^\+12025550(\d{3})$/.exec(phone);
  if (!m) return false;
  const n = Number(m[1]);
  return n >= ROBOT_PHONE_FIRST && n <= ROBOT_PHONE_LAST;
}

/** Throws unless the number is in the live robot's slice. */
export function assertRobotPhone(phone: string): string {
  if (!isRobotPhone(phone)) throw new Error('Phone is outside the live robot\u2019s reserved range');
  return phone;
}

/** A number from the live robot's slice; `pick` is injectable for tests. */
export function robotPhone(pick: (minInclusive: number, maxExclusive: number) => number = randomInt): string {
  const n = pick(ROBOT_PHONE_FIRST, ROBOT_PHONE_LAST + 1);
  return assertRobotPhone(`${ROBOT_PHONE_PREFIX}0${n}`);
}
