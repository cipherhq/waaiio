/**
 * Locks the Owner-approved wording (2026-12-02, "Approve the words") for the
 * new-sign-in and bank-transfer account emails. A change here needs a new
 * Owner approval.
 */
import { describe, it, expect } from 'vitest';
import { newDeviceSignInEmail, bankTransferAccountChangedEmail } from '@/lib/email/templates';

// Visible text: tags removed, then the space a closing </strong> leaves before a comma dropped.
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/\s+/g, ' ').replace(/ ,/g, ',');

describe('approved security email wording', () => {
  it('new sign-in email', () => {
    const mail = newDeviceSignInEmail({
      name: 'Ada', time: 'Tue, 02 Dec 2026 10:00:00 GMT', ip: '203.0.113.9',
      device: 'Mobile device', location: 'NG', resetUrl: 'https://www.waaiio.com/forgot-password',
    });
    expect(mail.subject).toBe('New sign-in to your Waaiio account');
    const body = text(mail.html);
    // The heading reuses the approved subject.
    expect(body).toContain('New sign-in to your Waaiio account Hi Ada,');
    expect(body).toContain("Hi Ada, your Waaiio account was just signed in to from a device we haven't seen before.");
    for (const label of ['Time', 'Device', 'Location', 'IP address']) expect(body).toContain(label);
    expect(body).toContain('If this was you, no action is needed.');
    expect(body).toContain("If this wasn't you, change your password now.");
    expect(body).toContain('Change Password Now');
  });

  it.each([
    ['added', 'added'],
    ['updated', 'changed'],
    ['removed', 'removed'],
  ] as const)('bank transfer account email (%s)', (change, verb) => {
    const mail = bankTransferAccountChangedEmail('Ada Shop', change, '7890');
    expect(mail.subject).toBe(`Bank transfer account ${verb} — Ada Shop`);
    const body = text(mail.html);
    expect(body).toContain(`The bank account your customers pay into by direct transfer for Ada Shop was ${verb}.`);
    expect(body).toContain('****7890');
    expect(body).toContain("If this wasn't you, change your password now and contact Waaiio support. Customers may be sending money to this account.");
    expect(body).toContain('Review Payment Settings');
    expect(mail.html).not.toContain('1234567890');
  });
});
