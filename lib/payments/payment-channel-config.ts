/**
 * The "Accepted Payment Methods" choices in Settings → Payments, moved unchanged out of
 * PaymentsTab so the FAQ page's payment suggestion lists exactly the same methods (#1723 F23).
 * `countries: null` means every country.
 */
export const ALL_CHANNELS = ['card', 'bank_transfer', 'ussd', 'qr', 'mobile_money'] as const;
export type PaymentChannel = (typeof ALL_CHANNELS)[number];

export const CHANNEL_CONFIG: { id: PaymentChannel; label: string; description: string; countries: string[] | null }[] = [
  { id: 'card', label: 'Card (Visa, Mastercard, Verve)', description: 'Accept debit and credit card payments', countries: null },
  { id: 'bank_transfer', label: 'Bank Transfer', description: 'Direct bank transfer payments', countries: ['NG', 'GH'] },
  { id: 'ussd', label: 'USSD', description: 'Pay via USSD short codes', countries: ['NG', 'GH'] },
  { id: 'qr', label: 'QR Code', description: 'Scan-to-pay QR code payments', countries: ['NG'] },
  { id: 'mobile_money', label: 'Mobile Money', description: 'Mobile money wallet payments', countries: ['GH'] },
];
