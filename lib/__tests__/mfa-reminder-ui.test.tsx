// @vitest-environment jsdom
/**
 * #1175 F12 (W8, Q4 A; D4 A):
 * - W8 shows for a merchant without a verified authenticator and links to
 *   Settings > Account; dismissing hides it and stores the choice in
 *   user_metadata; once dismissed (or with two-step on) it is not shown.
 * - D4: the dismissal is a UI preference only. Catalog: the key is mentioned
 *   only by the reminder, its helper, and the slice 5a admin route that turns
 *   the reminder back on; no authorization path reads it.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const W8 = 'Protect your business: turn on two-step sign-in in Settings.';
const m = vi.hoisted(() => ({ updateUser: vi.fn(async () => ({ data: {}, error: null })) }));
vi.mock('next/link', () => ({ default: ({ children, ...p }: any) => React.createElement('a', p, children) }));
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({ auth: { updateUser: m.updateUser } }) }));

beforeEach(() => vi.clearAllMocks());
afterEach(() => cleanup());

describe('W8 reminder (F12)', () => {
  it('who sees it: no verified authenticator and not dismissed', async () => {
    const { shouldShowTwoStepReminder } = await import('@/lib/auth/two-step-reminder');
    expect(shouldShowTwoStepReminder({ factors: [], user_metadata: {} })).toBe(true);
    expect(shouldShowTwoStepReminder({ factors: [{ factor_type: 'totp', status: 'unverified' }], user_metadata: {} })).toBe(true);
    expect(shouldShowTwoStepReminder({ factors: null, user_metadata: { two_step_reminder_dismissed: false } })).toBe(true);
    expect(shouldShowTwoStepReminder({ factors: [{ factor_type: 'totp', status: 'verified' }], user_metadata: {} })).toBe(false);
    expect(shouldShowTwoStepReminder({ factors: [], user_metadata: { two_step_reminder_dismissed: true } })).toBe(false);
  });

  it('shows W8 with a link to Settings > Account; Dismiss hides it and stores the choice', async () => {
    const { TwoStepReminder } = await import('@/components/dashboard/TwoStepReminder');
    render(<TwoStepReminder />);
    expect(screen.getByText(W8)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Go to Settings' }).getAttribute('href')).toBe('/dashboard/settings?tab=account');
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(W8)).toBeNull();
    await waitFor(() => expect(m.updateUser).toHaveBeenCalledWith({ data: { two_step_reminder_dismissed: true } }));
  });

  it('the dashboard layout shows it only through the helper, outside impersonation', () => {
    const src = readFileSync(join(process.cwd(), 'app/dashboard/layout.tsx'), 'utf8');
    expect(src.match(/shouldShowTwoStepReminder\(user\) && <TwoStepReminder \/>/g)).toHaveLength(1);
    const impersonationBranch = src.slice(src.indexOf('isImpersonating>'), src.indexOf('</DashboardProvider>'));
    expect(impersonationBranch).not.toContain('TwoStepReminder');
  });
});

describe('D4: the dismissal is never read for authorization', () => {
  it('only the reminder, its helper and the admin recovery route mention the key', () => {
    const roots = ['app', 'lib', 'components', 'admin/src', 'middleware.ts'];
    const hits: string[] = [];
    const scan = (p: string) => {
      const full = join(process.cwd(), p);
      if (statSync(full).isDirectory()) {
        for (const n of readdirSync(full)) if (n !== 'node_modules' && n !== '__tests__') scan(join(p, n));
      } else if (/\.(ts|tsx)$/.test(p) && /two_step_reminder_dismissed|TWO_STEP_REMINDER_DISMISSED_KEY/.test(readFileSync(full, 'utf8'))) {
        hits.push(relative(process.cwd(), full).split(sep).join('/'));
      }
    };
    roots.forEach(scan);
    expect(hits.sort()).toEqual([
      'app/api/admin/signin-recovery/route.ts',
      'components/dashboard/TwoStepReminder.tsx',
      'lib/auth/two-step-reminder.ts',
    ]);
  });
});
