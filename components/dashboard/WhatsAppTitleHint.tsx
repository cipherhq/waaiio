'use client';

import { truncTitle } from '@/lib/bot/utils/truncate';

/**
 * How the bot shortens a long name in a WhatsApp list row.
 * - 'word': truncTitle (lib/bot/utils/truncate.ts) — products, categories,
 *   events, ticket types, giving categories.
 * - 'hard': `name.slice(0, limit - 1) + '…'` — the booking service list
 *   (scheduling.flow.ts) and the table list (table-reservation.flow.ts).
 */
export type TitleCut = 'word' | 'hard';

export function previewTitle(name: string, limit: number, cut: TitleCut): string {
  if (name.length <= limit) return name;
  return cut === 'hard' ? name.slice(0, limit - 1) + '…' : truncTitle(name, limit);
}

interface Props {
  value: string;
  /** WhatsApp list row titles show 24 characters. */
  limit?: number;
  cut?: TitleCut;
  id?: string;
}

/**
 * Soft hint under a name field the bot shows as a WhatsApp list title.
 * Counts characters the way the bot does (string length of the saved, trimmed
 * name) and, once over, previews what WhatsApp will show. Never blocks saving.
 */
export function WhatsAppTitleHint({ value, limit = 24, cut = 'word', id }: Props) {
  const name = value.trim();
  const over = name.length > limit;
  return (
    <p
      id={id}
      aria-live="polite"
      data-testid="whatsapp-title-hint"
      className={`mt-1 break-words text-xs ${over ? 'text-amber-700 dark:text-amber-400' : 'text-gray-500 dark:text-gray-400'}`}
    >
      {!name ? null : over
        ? `${name.length} / ${limit} — WhatsApp will show "${previewTitle(name, limit, cut)}". Shorten to fit.`
        : `${name.length} / ${limit} — fits in WhatsApp lists`}
    </p>
  );
}
