/** #1666 r5 F10, B4: J1/J2 refuse anything but staging and the four QA shops. */
import { describe, expect, it } from 'vitest';
import { assertQaShop, assertRobotStagingTarget, assertStagingSupabaseUrl } from '../target-guard';
import { QA_SHOPS, QA_SHOP_IDS } from '../../qa-shops/shops';

describe('staging target', () => {
  it('accepts exactly https://staging.waaiio.com', () => {
    expect(assertRobotStagingTarget('https://staging.waaiio.com')).toBe('https://staging.waaiio.com');
    expect(assertRobotStagingTarget('https://staging.waaiio.com/')).toBe('https://staging.waaiio.com');
  });
  it('refuses production, previews, local hosts, plain http and look-alikes', () => {
    for (const u of ['https://www.waaiio.com', 'https://waaiio.com', 'https://admin.waaiio.com', 'http://staging.waaiio.com',
      'http://localhost:3000', 'https://waaiiostaging-git-x.vercel.app', 'https://staging.waaiio.com.evil.test',
      'https://cxcmiqotkowhxinjbytg.supabase.co', 'https://staging.waaiio.com/dashboard', 'not a url'])
      expect(() => assertRobotStagingTarget(u), u).toThrow(/FAIL-CLOSED|Invalid/);
  });
  it('refuses the production database id and any non-staging Supabase project', () => {
    expect(() => assertStagingSupabaseUrl('https://cxcmiqotkowhxinjbytg.supabase.co')).toThrow(/production/);
    expect(() => assertStagingSupabaseUrl('https://otherref.supabase.co')).toThrow(/not the staging/);
    expect(() => assertStagingSupabaseUrl('https://tqjvrzopvtczxfxiwmnz.supabase.co')).not.toThrow();
  });
});

describe('QA shop allowlist', () => {
  it('has exactly the four agreed shops, all named "QA ..." with fixed ids', () => {
    expect(Object.values(QA_SHOPS).map(s => s.name)).toEqual(['QA Kitchen', 'QA Salon', 'QA Boutique', 'QA Lounge']);
    expect(new Set(QA_SHOP_IDS).size).toBe(4);
    for (const id of QA_SHOP_IDS) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
  it('accepts a QA shop only when id and name match the same entry', () => {
    expect(assertQaShop({ id: QA_SHOPS.salon.id, name: 'QA Salon' }).key).toBe('salon');
    expect(() => assertQaShop({ id: QA_SHOPS.salon.id, name: 'QA Kitchen' })).toThrow(/does not match/);
    expect(() => assertQaShop({ id: QA_SHOPS.salon.id, name: 'Bolanle Beauty Bar' })).toThrow(/does not match/);
  });
  it('refuses TestBiz and any other business id, even when named "QA ..."', () => {
    for (const b of [{ id: '10000000-0000-4000-8000-000000000001', name: 'TestBiz' },
      { id: '10000000-0000-4000-8000-000000000001', name: 'QA Salon' },
      { id: '00000000-0000-0000-0000-000000000000', name: 'QA Kitchen' }])
      expect(() => assertQaShop(b)).toThrow(/allowlist/);
  });
});
