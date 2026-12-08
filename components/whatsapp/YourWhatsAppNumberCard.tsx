'use client';

import { useEffect, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { LEAVE_WORDS, NUMBER_CARD } from '@/lib/own-number-setup-words';
import { useOwnNumberOpen } from '@/hooks/useOwnNumberOpen';
import { useOwnNumberInUseState } from '@/hooks/useOwnNumberInUse';
import { OwnNumberLeave } from '@/components/whatsapp/OwnNumberLeave';
import { OwnNumberChange } from '@/components/whatsapp/OwnNumberChange';

interface CardState {
  businessId: string;
  /** The shop's active dedicated row, if any. */
  number: string | null;
  /** Its id: the number to leave. */
  channelId: string | null;
  /** Connecting is on for this shop (also during the one-shop live test). */
  available: boolean;
  /** The shop may reconnect its own number (an active own-number row that is not retired), switch on or off. */
  refresh: boolean;
  /** S7c: the shop may change to another own number (connected, and the switch is on for it). */
  change: boolean;
}

/**
 * C8, "Your WhatsApp number" on WhatsApp Setup (Owner point 14, answer 14). Owner only: the status answers only
 * the shop's owner, so anyone else, or any failed read, sees no card. Leave (S7a) and Change (S7c): the server
 * checks both again.
 *
 * Words follow the switch being open to everyone only (approved S4 words: off text shows during the one-shop
 * live test). The Connect button follows `available`, so the test shop can still connect.
 * Own number = the shop sends from its own number with its own key (`usesOwnNumber`), or the server offers a
 * refresh of its own number (which is exactly when Reconnect is needed). Any other dedicated row shows no card.
 */
export function YourWhatsAppNumberCard({ businessId }: { businessId: string }) {
  const [state, setState] = useState<CardState | null>(null);
  /** Read the card again: after a leave, or when its answer was lost. */
  const [reads, setReads] = useState(0);
  /** The shop just left here: W7, and W8 when transfers are waiting. Kept per shop. */
  const [left, setLeft] = useState<{ businessId: string; transfers: number | null } | null>(null);
  const open = useOwnNumberOpen(`${businessId}:${reads}`);
  const inUse = useOwnNumberInUseState(businessId, reads);

  useEffect(() => {
    let current = true;
    void fetch(`/api/whatsapp/connection-status?business_id=${encodeURIComponent(businessId)}`, { cache: 'no-store' })
      .then(async res => {
        if (!res.ok) return;
        const data = await res.json();
        if (!current) return;
        const number = typeof data?.active_channel?.phone_number === 'string' ? data.active_channel.phone_number : null;
        const channelId = typeof data?.active_channel?.id === 'string' ? data.active_channel.id : null;
        setState({ businessId, number, channelId, available: data?.available === true, refresh: data?.refresh === true, change: data?.change === true });
      })
      .catch(() => {});
    return () => { current = false; };
  }, [businessId, reads]);

  // Kept per shop, so switching shop never shows the last shop's number. Wait for both answers.
  if (!state || state.businessId !== businessId || inUse === null) return null;

  const own = inUse || state.refresh;
  if (own && state.number) {
    return (
      <Card>
        <p className="mt-2 text-sm text-gray-600">{NUMBER_CARD.own(state.number)}</p>
        {state.refresh && (
          <Link href="/dashboard/whatsapp/connect" className="mt-3 inline-block rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50">
            {NUMBER_CARD.reconnect}
          </Link>
        )}
        <OwnNumberChange key={businessId} businessId={businessId} canStart={state.change} onChanged={() => setReads(n => n + 1)} />
        {state.channelId && (
          <OwnNumberLeave key={state.channelId} businessId={businessId}
            onLeft={transfers => { setLeft({ businessId, transfers }); setReads(n => n + 1); }}
            onUnsure={() => { setLeft({ businessId, transfers: null }); setReads(n => n + 1); }} />
        )}
      </Card>
    );
  }
  // A dedicated row that is not the shop's own number (or an own number without its number): say nothing.
  if (own || state.number) return null;

  // Shown only when the card, read again, says the shop is now on the shared number.
  const justLeft = left?.businessId === businessId ? left : null;
  return (
    <Card>
      {justLeft && (
        <div role="status" className="mt-2 space-y-2 text-sm text-gray-700">
          <p>{LEAVE_WORDS.done}</p>
          {!!justLeft.transfers && <p>{LEAVE_WORDS.transfers(justLeft.transfers)}</p>}
        </div>
      )}
      <p className="mt-2 text-sm text-gray-600">{open ? NUMBER_CARD.sharedOpen : NUMBER_CARD.sharedOff}</p>
      {state.available && (
        <Link href="/dashboard/whatsapp/connect" className="mt-3 inline-block rounded-lg bg-brand px-4 py-2 text-sm font-medium text-white hover:bg-brand/90">
          {NUMBER_CARD.connect}
        </Link>
      )}
    </Card>
  );
}

function Card({ children }: { children: ReactNode }) {
  return (
    <div className="rounded-xl border border-gray-100 bg-white p-6" data-testid="your-whatsapp-number">
      <h2 className="text-sm font-semibold text-gray-900">{NUMBER_CARD.title}</h2>
      {children}
    </div>
  );
}
