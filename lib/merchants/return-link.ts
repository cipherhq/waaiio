/**
 * Where "Return to WhatsApp" goes on a customer page: the shop's own waaiio.com/m/CODE link, which always opens
 * the number the shop uses now. Built on the server from the record the page was already allowed to read.
 *
 * Null (no button) when the shop is not active, messaging is paused, or it has no usable code. The link
 * carries the public shop code only, never an id or a number.
 */
import { buildShortMerchantLink } from '@/lib/url';

/** Columns to add to a page's existing shop read. */
export const RETURN_LINK_COLUMNS = 'bot_code, status, messaging_suspended';

export interface ReturnLinkShop {
  bot_code?: string | null;
  status?: string | null;
  messaging_suspended?: boolean | null;
}

export function shopReturnLink(shop: ReturnLinkShop | null | undefined): string | null {
  if (!shop?.bot_code || shop.status !== 'active' || shop.messaging_suspended === true) return null;
  const link = buildShortMerchantLink(shop.bot_code, '');
  return link.endsWith(`/m/${shop.bot_code}`) ? link : null;
}
