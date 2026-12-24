// Synthetic service RPC fixture. The real database acceptance suite proves the locked snapshot.
export const PAYOUT_CLAIM_TOKEN_FIXTURE = ['12345678','1234','4123','8123','123456789abc'].join('-');
export function fakePayoutClaimSnapshot(args: Record<string, unknown>, businessId = 'b1', claimToken = PAYOUT_CLAIM_TOKEN_FIXTURE) {
  const method = args.p_transfer_method;
  return {
    payout_id: args.p_payout_id, business_id: businessId, account_id: args.p_expected_account_id,
    claim_token: claimToken, provider_key: `payout_${args.p_payout_id}`,
    net_amount: args.p_expected_amount, amount_minor: Math.round(Number(args.p_expected_amount) * 100),
    currency: args.p_expected_currency, transfer_method: method, country_code: args.p_expected_country ?? 'NG',
    country_currency: args.p_expected_currency, country_gateway: args.p_expected_gateway ?? 'paystack', account_gateway: method === 'stripe_transfer' ? 'stripe' : 'paystack',
    verification_level: 'basic', verification_limit_major: 500000, verified_at_epoch: '1704067200.000000', bank_code: method === 'paystack_transfer' ? '058' : null,
    account_number: method === 'paystack_transfer' ? '0000000000' : null, account_name: method === 'paystack_transfer' ? 'Fixture' : null,
    stripe_account_id: method === 'stripe_transfer' ? 'acct_test' : null,
  };
}
