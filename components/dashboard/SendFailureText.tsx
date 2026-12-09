import Link from 'next/link';
import { REPLY_LIMIT_TOP_UP } from '@/lib/own-number-words';

/**
 * Why a staff message was not sent. "Top up to keep replying" (Q14, M598) links to billing, where credit is
 * topped up, so the staff member is never left with a dead end (T-H9).
 */
export function SendFailureText({ text }: { text: string }) {
  if (text === REPLY_LIMIT_TOP_UP) {
    return <Link href="/dashboard/billing" className="font-medium underline">{text}</Link>;
  }
  return <>{text}</>;
}
