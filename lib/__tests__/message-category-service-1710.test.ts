/**
 * #1710 PR A: free-form messages a shop sends outside the bot's reply turn carry
 * messageCategory 'service'. The send guard (check_or_authorize_send) refuses a shop's
 * message with no category, so without it these notices, prompts and reminders never went out.
 *
 * 1. Behaviour: the recurring-setup prompts (#1737, second cause) run for real with a recording sender.
 * 2. Source check: every free-form send in the files this PR fixed still names a category,
 *    so a later edit cannot drop it unnoticed. (A source check, not a behaviour test.)
 */
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), withContext: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn() }) },
}));

const { handleRecurringSetupInteraction } = await import('@/lib/payments/recurring-setup');

const INTENT = '11111111-1111-4111-8111-111111111111';
const BIZ = '22222222-2222-4222-8222-222222222222';
const USER = '44444444-4444-4444-8444-444444444444';

function db(status: string) {
  const intent = {
    id: INTENT, source_payment_id: 'p1', business_id: BIZ, user_id: USER, service_id: null, amount: 5000, currency: 'NGN',
    frequency: status === 'offered' ? null : 'weekly', status, provider: 'paystack',
    expires_at: new Date(Date.now() + 86_400_000).toISOString(),
  };
  const q: Record<string, unknown> = {};
  for (const k of ['select', 'eq', 'update', 'in']) q[k] = () => q;
  q.single = async () => ({ data: { ...intent, name: 'Shop' }, error: null });
  q.maybeSingle = q.single;
  return { from: () => q, rpc: async () => ({ data: { transitioned: true }, error: null }) } as never;
}

describe('#1710 recurring setup prompts are service replies', () => {
  it('the frequency buttons carry messageCategory service', async () => {
    const sender = { sendButtons: vi.fn(async () => ({ success: true })), sendText: vi.fn(async () => ({ success: true })) };
    await handleRecurringSetupInteraction(db('offered'), INTENT, BIZ, USER, '+2348000000000', 'setup', sender as never);
    expect(sender.sendButtons).toHaveBeenCalledOnce();
    expect((sender.sendButtons.mock.calls[0] as unknown[])[0]).toMatchObject({ messageCategory: 'service' });
  });

  it('the consent buttons carry messageCategory service', async () => {
    const sender = { sendButtons: vi.fn(async () => ({ success: true })), sendText: vi.fn(async () => ({ success: true })) };
    await handleRecurringSetupInteraction(db('offered'), INTENT, BIZ, USER, '+2348000000000', 'recurring_freq:weekly', sender as never);
    const consent = sender.sendButtons.mock.calls.map(c => (c as unknown[])[0] as { body: string; messageCategory?: string })
      .find(m => m.body.includes('Recurring Payment Consent'));
    expect(consent?.messageCategory).toBe('service');
  });
});

const FIXED = [
  'app/api/waitlist/notify/route.ts', 'app/api/bookings/[id]/status/route.ts', 'app/api/bookings/[id]/reschedule/route.ts',
  'app/api/reservations/notify-cancel/route.ts', 'app/api/reservations/notify-checkin/route.ts', 'app/api/contracts/revoke/route.ts',
  'app/api/contracts/bulk-send/route.ts', 'app/api/contracts/resend/route.ts', 'app/api/polls/[id]/send/route.ts',
  'app/api/integrations/external-booking/route.ts', 'app/api/queue/update/route.ts', 'app/api/queue/toggle-pause/route.ts',
  'app/api/queue/call-next/route.ts', 'app/api/surveys/[id]/send/route.ts', 'app/api/orders/request-balance/route.ts',
  'app/api/orders/bulk-update-status/route.ts', 'app/api/orders/quote-reject/route.ts', 'app/api/orders/quote-respond/route.ts',
  'app/api/events/invite/route.ts', 'app/api/invite-optin/route.ts', 'app/api/cron/balance-reminder/route.ts',
  'app/api/cron/quote-expiry/route.ts', 'app/api/cron/subscription-reminders/route.ts', 'app/api/cron/reminders/route.ts',
  'lib/waitlist/auto-notify.ts', 'lib/payments/notify-charge-failed.ts', 'lib/payments/recurring-setup.ts',
];
// Free-form sends only; templates get their Meta category in the follow-up (PR B).
const SEND = /(\.send(Text|Buttons|List|Image|Document)\s*\(|\bsendOrEmail\s*\()/g;

function uncategorised(file: string): number[] {
  const s = readFileSync(file, 'utf8');
  const out: number[] = [];
  for (const m of s.matchAll(SEND)) {
    let i = m.index! + m[0].length; let depth = 1;
    while (i < s.length && depth) { depth += s[i] === '(' ? 1 : s[i] === ')' ? -1 : 0; i++; }
    const arg = s.slice(m.index! + m[0].length, i - 1);
    if (!arg.includes('messageCategory')) out.push(s.slice(0, m.index).split('\n').length);
  }
  return out;
}

describe('#1710 every free-form send in the fixed files names a category (source check)', () => {
  it.each(FIXED)('%s', file => { expect(uncategorised(file)).toEqual([]); });
});
