/**
 * The shared staging QA shop set (#1666 r5 S12, #1665 S8; Owner Q4 answer 2026-12-29).
 *
 * One list, read by the seed script (scripts/qa-shops/seed.ts), the live robot's target guard and
 * #1665's conversation tester. Each shop has a fixed id, so the robots' allowlist is exact: any other
 * business id (TestBiz, JHDC, a real merchant) is refused. Never add a shop here without an Owner OK.
 */
export type QaShopKey = 'kitchen' | 'salon' | 'boutique' | 'lounge';

export interface QaShop {
  key: QaShopKey;
  id: string;
  name: string;
  slug: string;
  country: 'NG' | 'US';
  /** Which robot journeys and chats use it. */
  usedBy: string;
}

export const QA_SHOPS: Readonly<Record<QaShopKey, QaShop>> = Object.freeze({
  kitchen: { key: 'kitchen', id: '0a0a1666-0000-4000-8000-000000000001', name: 'QA Kitchen', slug: 'qa-kitchen', country: 'NG', usedBy: 'live robot J1; #1665 food chats' },
  salon: { key: 'salon', id: '0a0a1666-0000-4000-8000-000000000002', name: 'QA Salon', slug: 'qa-salon', country: 'US', usedBy: 'live robot J2; #1665 appointment chats' },
  boutique: { key: 'boutique', id: '0a0a1666-0000-4000-8000-000000000003', name: 'QA Boutique', slug: 'qa-boutique', country: 'US', usedBy: '#1665 clothes chats' },
  lounge: { key: 'lounge', id: '0a0a1666-0000-4000-8000-000000000004', name: 'QA Lounge', slug: 'qa-lounge', country: 'NG', usedBy: '#1665 reservation and language chats' },
});

export const QA_SHOP_IDS: readonly string[] = Object.freeze(Object.values(QA_SHOPS).map(s => s.id));
