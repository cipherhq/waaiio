'use client';

import { StyledQRCode } from '@/components/ui/StyledQRCode';
import { parseAlertConfirmation } from '@/lib/whatsapp/prefill-messages';

const buttonClass = 'rounded-lg border border-gray-300 px-3 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-800';

export function safeAlertConfirmationLink(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.hostname !== 'wa.me' || url.username || url.password || url.port || url.hash) return null;
    if (!/^\/\d{7,15}$/.test(url.pathname)) return null;
    if (!parseAlertConfirmation(url.searchParams.get('text') || '')) return null;
    return value;
  } catch { return null; }
}

/** Display an already validated, recipient-bound WhatsApp enrollment invitation. */
export function AlertConfirmationLink({ url, expiresAt, label, onCopy }: {
  url: string;
  expiresAt?: string;
  label: string;
  onCopy: () => void;
}) {
  return (
    <div className="mt-4 rounded-lg bg-gray-50 p-4 dark:bg-gray-800">
      <p className="text-sm text-gray-700 dark:text-gray-200">The recipient can open this link on their phone or scan the QR code, then press <strong>Send</strong> in WhatsApp to agree to these business alerts. Either option works; they do not need both.</p>
      <a href={url} target="_blank" rel="noopener noreferrer" className="mt-3 inline-block rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-white">Open WhatsApp to confirm</a>
      <button type="button" className={`${buttonClass} ml-2`} onClick={onCopy}>Copy confirmation link</button>
      <details className="mt-3"><summary className="cursor-pointer text-sm font-medium text-gray-700 dark:text-gray-200">Show QR code</summary><div className="mt-3 inline-block rounded-lg bg-white p-3"><StyledQRCode value={url} size={168} title={`Confirm alerts for ${label}`} /></div></details>
      <p className="mt-2 text-xs text-gray-500">{expiresAt && <>Expires {new Date(expiresAt).toLocaleString()}. </>}Scanning or opening alone does not activate alerts.</p>
    </div>
  );
}
