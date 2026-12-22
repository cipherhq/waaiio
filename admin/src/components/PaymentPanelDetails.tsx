import { useEffect, useState } from 'react';
import { adminApiGet } from '@/lib/adminApi';
import { DetailRow } from '@/components/DetailModal';
import { money } from '@/components/PaidAmounts';
import { w17Reason } from '@/lib/payoutWords';

/**
 * Admin redesign step 6, PR-5b (r5 F22–F26): "what was paid to who" for one
 * payment. Every value and label is worked out on the server
 * (lib/admin-payment-panel.ts) and only shown here. For admin and finance on a
 * Waaiio-held payment, "owed now" comes from the payout figures route, called
 * once when the panel opens; a reply for an earlier payment is dropped (Q4).
 */
export interface PaymentPanel {
  route: { kind: string; label: string };
  received: number;
  merchant_gross?: number;
  not_received?: string | null;
  waaiio_fee: { amount: number | null; label: string | null; after_refund: boolean };
  provider_fee: { amount: number | null; label: string | null; proof?: 'verified' | 'recorded' | 'unknown' };
  shop_gets: { amount: number | null; label: string | null; proof?: 'verified' | 'recorded' | 'unknown' };
  refunded: { amount: number; full: boolean } | null;
  tax: number | null;
  refund_words: string[];
  balance:
    | { visible: false; label: string }
    | { visible: true; applies: boolean; shop_id: string | null; currency: string | null; last_payout: { label: string; reference: string | null; paid_at: string | null } | null };
}

type Owed = { paymentId: string; status: 'loading' | 'ready' | 'error'; text?: string };

const shown = (part: { amount: number | null; label: string | null }, currency: string | null) =>
  part.label ?? (part.amount === null ? '—' : money(part.amount, currency));

export function PaymentPanelDetails({ paymentId, panel, currency }: { paymentId: string; panel: PaymentPanel; currency: string | null }) {
  const [owed, setOwed] = useState<Owed | null>(null);
  const balance = panel.balance;
  // The shop and currency the server resolved for this payment (its own, else its booking's).
  const businessId = balance.visible ? balance.shop_id : null;
  const balanceCurrency = balance.visible ? balance.currency : null;
  const wantsFigures = balance.visible && balance.applies && !!businessId && !!balanceCurrency;

  useEffect(() => {
    if (!wantsFigures) { setOwed(null); return; }
    let active = true;
    setOwed({ paymentId, status: 'loading' });
    void (async () => {
      try {
        const code = balanceCurrency || '';
        const res = await adminApiGet(`/api/admin/payouts/figures?businessId=${encodeURIComponent(businessId!)}&currency=${encodeURIComponent(code)}`);
        const body = await res.json().catch(() => null);
        if (!active) return;
        if (!res.ok || !body?.figures) throw new Error('figures');
        const figures = body.figures as { refused?: string; owed_now?: unknown };
        if (figures.refused) setOwed({ paymentId, status: 'ready', text: `Can't be worked out: ${w17Reason(figures.refused)}` });
        else if (typeof figures.owed_now === 'number') setOwed({ paymentId, status: 'ready', text: money(figures.owed_now, code) });
        else throw new Error('figures');
      } catch { if (active) setOwed({ paymentId, status: 'error' }); }
    })();
    return () => { active = false; };
  }, [paymentId, wantsFigures, businessId, balanceCurrency]);

  return (
    <section aria-label="What was paid to who" className="space-y-0.5">
      <DetailRow label="Who holds the money" value={panel.route.label} />
      <DetailRow label="Received" value={panel.not_received ?? money(panel.received, currency)} />
      {panel.merchant_gross !== undefined && <DetailRow label="Merchant sale amount (excluding Waaiio Delivery)" value={money(panel.merchant_gross, currency)} />}
      {panel.refunded && <DetailRow label="Refunded" value={money(panel.refunded.amount, currency)} />}
      <DetailRow label={panel.waaiio_fee.after_refund ? 'Waaiio fee (after refund)' : 'Waaiio fee'} value={shown(panel.waaiio_fee, currency)} />
      <DetailRow label={panel.provider_fee.proof === 'recorded' ? 'Provider fee (recorded, unverified)' : 'Provider fee'} value={shown(panel.provider_fee, currency)} />
      <DetailRow label={panel.shop_gets.proof === 'recorded' ? 'Recorded merchant share (before tax, refunds and adjustments)' : 'Shop gets from this payment (before tax, refunds and adjustments)'} value={shown(panel.shop_gets, currency)} />
      {panel.tax !== null && <DetailRow label="Tax" value={money(panel.tax, currency)} />}
      {panel.refund_words.map(word => <DetailRow key={word} label="Refund" value={word} />)}

      {['own_account', 'split', 'bank'].includes(panel.route.kind) && <p className="py-2 text-xs text-gray-500">This payment is excluded from Waaiio-held payouts.</p>}
      {!balance.visible && <DetailRow label="Shop balance" value={balance.label} />}
      {balance.visible && balance.applies && (
        <div aria-label="Shop balance (all Waaiio-held sales)" className="mt-2 rounded-lg border border-gray-200 p-3 dark:border-gray-700">
          <p className="mb-1 text-xs font-semibold uppercase text-gray-500">Shop balance (all Waaiio-held sales)</p>
          <DetailRow
            label="Owed now"
            value={!wantsFigures ? "Can't be worked out: shop or currency not known" : owed?.paymentId !== paymentId || owed.status === 'loading' ? 'Loading…' : owed.status === 'error' ? "Couldn't load the shop balance." : owed.text ?? '—'}
          />
          <DetailRow
            label="Last payout"
            value={balance.last_payout ? `${balance.last_payout.label}${balance.last_payout.reference ? ` · ${balance.last_payout.reference}` : ''}` : 'No payout yet'}
          />
        </div>
      )}
    </section>
  );
}
