'use client';

import { ReturnButton } from '@/components/ReturnToShop';

/**
 * "Return to WhatsApp" button on the payment success page: back to the exact chat the payment came from
 * (#230), or the platform number. Every other page uses ReturnToShop (the shop's waaiio.com link).
 */
export function ReturnToWhatsApp({ phone }: { phone?: string }) {
  // Use business phone if provided, otherwise fall back to platform number
  // Priority: business channel number → US shared number (primary platform) → NG
  const waNumber = phone?.replace(/[^0-9]/g, '')
    || process.env.NEXT_PUBLIC_WHATSAPP_NUMBER_US
    || process.env.NEXT_PUBLIC_WHATSAPP_NUMBER_NG
    || '12029226251'; // Hardcoded US shared number as last resort

  const waLink = waNumber ? `https://wa.me/${waNumber}` : '#';

  return <ReturnButton href={waLink} />;
}
