'use client';

import { useState } from 'react';
import Link from 'next/link';
import { createClient } from '@/lib/supabase/client';
import { NEW_REMINDER_DISMISS, NEW_REMINDER_SETTINGS, W8_REMINDER } from '@/lib/auth/two-step-messages';
import { TWO_STEP_REMINDER_DISMISSED_KEY } from '@/lib/auth/two-step-reminder';


/**
 * W8 reminder (#1175 F12, Q4 A): shown to merchants without two-step sign-in;
 * once dismissed it does not come back for that merchant (slice 5a brings it
 * back after an admin removes a lost authenticator).
 */
export function TwoStepReminder() {
  const [hidden, setHidden] = useState(false);
  if (hidden) return null;

  async function dismiss() {
    setHidden(true);
    await createClient().auth.updateUser({ data: { [TWO_STEP_REMINDER_DISMISSED_KEY]: true } }).catch(() => {});
  }

  return (
    <div role="status" className="flex flex-wrap items-center gap-3 border-b border-brand-100 bg-brand-50 px-4 py-2.5 text-sm text-brand-900 sm:px-6">
      <span className="flex-1">{W8_REMINDER}</span>
      <Link href="/dashboard/settings?tab=account" className="font-semibold text-brand hover:underline">{NEW_REMINDER_SETTINGS}</Link>
      <button type="button" onClick={dismiss} className="text-gray-500 hover:text-gray-700">{NEW_REMINDER_DISMISS}</button>
    </div>
  );
}
