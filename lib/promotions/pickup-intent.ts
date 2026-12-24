const PICKUP_REFERENCE = /^PICKUP (WAA-(?:[A-F0-9]{6}|[A-F0-9]{4}(?:-[A-F0-9]{4}){3}))$/i;

/** No service code emission until physical-handover policy is confirmed and explicitly enabled. */
export function customerPickupEnabled(): boolean {
  return process.env.WHATSAPP_PROMO_PICKUP_SERVICE_APPROVED === 'true';
}

/** Reserve explicit claim-shaped requests; ordinary ordering uses the word pickup. */
export function isPickupCommand(text: string): boolean {
  return /^PICKUP\s+WAA(?:-|\s|$)/i.test(text.trim());
}

export function parsePickupReference(text: string): string | null {
  return text.trim().match(PICKUP_REFERENCE)?.[1]?.toUpperCase() ?? null;
}

export function canRequestPickup(row: { verification_mode?: string; verification_status?: string; fulfillment_status?: string }): boolean {
  return row.verification_mode === 'secure_pickup' && ['phone_verified','locked'].includes(row.verification_status ?? '')
    && ['pending','processing'].includes(row.fulfillment_status ?? '');
}
