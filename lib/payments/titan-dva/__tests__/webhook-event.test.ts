import { describe, expect, it } from 'vitest';
import {
  inspectTitanDvaCharge,
  inspectTitanDvaNonCharge,
} from '../webhook-event';

const authority = { domain: 'test', integrationId: 1001 } as const;
const accountNumber = '1230000001';
const customerCode = 'CUS_synthetic123';
function charge(overrides: Record<string, unknown> = {}) {
  return {
    event: 'charge.success',
    data: {
      id: 1234567890,
      domain: 'test',
      status: 'success',
      channel: 'dedicated_nuban',
      currency: 'NGN',
      reference: 'synthetic-dva-reference',
      amount: 1234500,
      fees: 12345,
      customer: { customer_code: customerCode, email: 'synthetic@example.com' },
      authorization: {
        channel: 'dedicated_nuban',
        receiver_bank_account_number: accountNumber,
        sender_bank_account_number: 'XXXXXX1234',
        account_name: null,
      },
      metadata: { receiver_account_number: accountNumber, custom_fields: [] },
      fees_split: null,
      ...overrides,
    },
  };
}
describe('Titan DVA authenticated webhook inspection', () => {
  it('returns only normalized payment evidence from the signed test charge shape', () => {
    const result = inspectTitanDvaCharge(charge(), authority, false);
    expect(result).toEqual({
      kind: 'charge',
      facts: {
        transactionId: '1234567890',
        domain: 'test',
        reference: 'synthetic-dva-reference',
        amountKobo: 1234500,
        feeKobo: 12345,
        customerCode,
        accountNumber,
      },
    });
    expect(JSON.stringify(result)).not.toContain('synthetic@example.com');
    expect(JSON.stringify(result)).not.toContain('XXXXXX1234');
  });

  it('preserves ordinary reference routing even with dedicated_nuban markers', () => {
    expect(inspectTitanDvaCharge(charge(), authority, true)).toEqual({ kind: 'ordinary' });
    expect(inspectTitanDvaCharge(charge({ channel: 'bank_transfer', authorization: { channel: 'bank_transfer' } }),
      authority, false)).toEqual({ kind: 'ordinary' });
  });

  it('passes receiving-number evidence to the locked database lookup even for currently unknown accounts', () => {
    expect(inspectTitanDvaCharge(charge(), authority, false)).toMatchObject({
      kind: 'charge', facts: { accountNumber },
    });
  });

  it.each([
    { currency: 'USD' }, { currency: undefined }, { domain: 'live' },
    { amount: 1.1 }, { fees: -1 }, { fees: undefined }, { fees: 1234501 },
    { status: 'failed' }, { id: 'untrusted' }, { reference: '' }, { customer: {} },
    { authorization: { channel: 'card', receiver_bank_account_number: accountNumber } },
    { metadata: { receiver_account_number: '1230000002' } },
    { authorization: { channel: 'dedicated_nuban', receiver_bank_account_number: 'not-a-number' } },
  ])('rejects malformed or conflicting payment evidence: %s', overrides => {
    expect(inspectTitanDvaCharge(charge(overrides), authority, false)).toEqual({
      kind: 'review', reason: 'invalid_charge',
    });
  });

  it('routes unsupported split payments into review without changing the platform route', () => {
    const event = charge({ split: { shares: { paystack: 12345, integration: 123450 } } });
    expect(inspectTitanDvaCharge(event, authority, false)).toEqual({
      kind: 'review', reason: 'unsupported_split',
    });
  });

  it('accepts assignment without a domain only under exact authenticated integration and bank', () => {
    const event = { event: 'dedicatedaccount.assign.success', data: {
      customer: { customer_code: customerCode, email: 'synthetic@example.com' },
      dedicated_account: {
        id: 123, account_name: 'TEST-MANAGED-ACCOUNT', account_number: accountNumber,
        active: true, assigned: true, currency: 'NGN',
        assignment: { integration: authority.integrationId },
        bank: { slug: 'test-bank' },
      },
    } };
    expect(inspectTitanDvaNonCharge(event, authority)).toEqual({
      kind: 'assignment', customerCode, providerAccountId: 123, accountNumber,
      accountName: 'TEST-MANAGED-ACCOUNT', integrationId: 1001, domain: 'test', bankSlug: 'test-bank',
    });
    expect(inspectTitanDvaNonCharge(event, { domain: 'test', integrationId: 1002 })).toEqual({
      kind: 'review', reason: 'invalid_assignment',
    });
    expect(inspectTitanDvaNonCharge(event, { domain: 'live', integrationId: 1001 })).toEqual({
      kind: 'review', reason: 'invalid_assignment',
    });
  });

  it('discards all identity-notification data and treats refund events only as lookup hints', () => {
    expect(inspectTitanDvaNonCharge({
      event: 'customeridentification.success', data: { sensitive: 'do-not-retain' },
    }, authority)).toEqual({ kind: 'identity_notification' });
    expect(inspectTitanDvaNonCharge({
      event: 'refund.pending', data: { id: 456, domain: 'test', integration: 1001,
        transaction_reference: 'synthetic-dva-reference', reference: 'different-refund-reference',
        status: 'pending', amount: 10000, customer: { email: 'synthetic@example.com' } },
    }, authority)).toEqual({
      kind: 'refund_hint', transactionReference: 'synthetic-dva-reference', refundId: '456', domain: 'test',
    });
  });
});
