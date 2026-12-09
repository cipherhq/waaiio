/**
 * One bank account check for a pool rider (WD-F46 sign-up, WD-F56 change, desk sign-up): Paystack resolves the
 * account name, it is compared with the name on the rider's ID, and a transfer recipient is created. The database
 * gets only the last 4 digits and a keyed HMAC of the account number.
 */
import { maskedNumber, namesMatch, normaliseAccountNumber } from './identity';
import { createRecipient, resolveAccount } from './paystack';

export interface CheckedAccount {
  bank_code: string;
  last4: string;
  hmac: string;
  resolved_name: string;
  name_match: 'pass' | 'mismatch';
  recipient_code: string;
}

export type AccountCheck = { ok: true; account: CheckedAccount } | { ok: false; reason: 'invalid_number' | 'not_found' | 'unavailable' | 'not_configured' };

export async function checkBankAccount(idName: string, bankCode: string, accountInput: unknown): Promise<AccountCheck> {
  const number = normaliseAccountNumber(accountInput);
  if (!number) return { ok: false, reason: 'invalid_number' };
  const resolved = await resolveAccount(number, bankCode);
  if (!resolved.ok) return { ok: false, reason: resolved.reason };
  const recipient = await createRecipient(resolved.value, number, bankCode);
  if (!recipient.ok) return { ok: false, reason: recipient.reason === 'not_found' ? 'unavailable' : recipient.reason };
  const masked = maskedNumber('bank', number);
  return {
    ok: true,
    account: {
      bank_code: bankCode, last4: masked.last4, hmac: masked.hmac, resolved_name: resolved.value,
      name_match: namesMatch(idName, resolved.value) ? 'pass' : 'mismatch', recipient_code: recipient.value,
    },
  };
}
