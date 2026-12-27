/**
 * F19 quiet-shop paused-reply copy. The pointer must send a paused-bot customer to the
 * free WEB STOREFRONT (waaiio.com/s/<slug>), never to waaiio.com/m/<code> — that is the
 * WhatsApp order deep-link and would loop straight back to the paused bot (Owner 2026-12-27).
 */
import { describe, it, expect } from 'vitest';
import { quietShopPointer } from '@/lib/bot/quiet-shop';

describe('quietShopPointer', () => {
  it('points to the free web storefront waaiio.com/s/<slug>, never /m/ or wa.me', () => {
    const msg = quietShopPointer('scent-house');
    expect(msg).toBe("This shop isn't taking WhatsApp messages right now. You can still reach it at waaiio.com/s/scent-house.");
    expect(msg).not.toContain('waaiio.com/m/'); // /m/ redirects to WhatsApp → the paused bot
    expect(msg).not.toContain('wa.me');
  });

  it('trims the slug', () => {
    expect(quietShopPointer('  shop-1  ')).toContain('waaiio.com/s/shop-1.');
  });

  it('falls back to the approved sentence minus the link when the slug is missing (no dead /s/ URL)', () => {
    const generic = "This shop isn't taking WhatsApp messages right now.";
    expect(quietShopPointer(null)).toBe(generic);
    expect(quietShopPointer('')).toBe(generic);
    expect(quietShopPointer('   ')).toBe(generic);
    expect(quietShopPointer(null)).not.toContain('waaiio.com/s/');
  });
});
