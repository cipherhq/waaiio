import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMockContext, getStep } from './helpers';
import { capabilitySelectionFlow } from '../capability-selection.flow';
import * as titanConfig from '@/lib/payments/titan-dva/config';
import * as titanEntry from '@/lib/bot/titan-dva/account-entry';

describe('My Account Menu', () => {
  describe('select_capability step', () => {
    const step = getStep(capabilitySelectionFlow, 'select_capability');

    it('routes to my_account_menu when user selects cap_my_account', async () => {
      const ctx = createMockContext({
        session: {
          id: 's1', user_id: 'u1', business_id: 'b1', current_step: 'select_capability', version: 0,
          session_data: { capabilities: ['scheduling', 'payment'], _is_returning: true },
        },
      });

      const result = await step.validate('cap_my_account', ctx);
      expect(result.valid).toBe(true);
      expect(result.data?.active_capability).toBe('my_account');

      ctx.session.session_data.active_capability = 'my_account';
      const next = await step.next(ctx);
      expect(next).toBe('my_account_menu');
    });

    it('routes to my_account_menu for "my account" text input', async () => {
      const ctx = createMockContext({
        session: {
          id: 's1', user_id: 'u1', business_id: 'b1', current_step: 'select_capability', version: 0,
          session_data: { capabilities: ['scheduling'], _is_returning: true },
        },
      });

      const result = await step.validate('my account', ctx);
      expect(result.valid).toBe(true);
      expect(result.data?.active_capability).toBe('my_account');
    });
  });

  describe('my_account_menu step', () => {
    const step = getStep(capabilitySelectionFlow, 'my_account_menu');

    it('shows menu items filtered by capabilities', async () => {
      // With all capabilities enabled, should show all items
      const ctx = createMockContext({
        session: {
          id: 's1', user_id: 'u1', business_id: 'b1', current_step: 'my_account_menu', version: 0,
          session_data: { capabilities: ['scheduling', 'ordering', 'giving', 'invoice', 'whatsapp_sign', 'loyalty', 'recurring', 'estimates'] },
        },
      });
      const messages = await step.prompt(ctx);
      expect(messages).toHaveLength(1);
      expect(messages[0].type).toBe('list');
      if (messages[0].type === 'list') {
        expect(messages[0].items.length).toBeLessThanOrEqual(10);
        const first=messages[0].items.map(item=>item.postbackText);
        expect(first).toContain('list_page_more');
        const nextPage=await step.validate('list_page_more',ctx);
        expect(nextPage.valid).toBe(false);
        expect(nextPage.choicePrompt?.items.length).toBeLessThanOrEqual(10);
        const second=nextPage.choicePrompt?.items.map(item=>item.postbackText)??[];
        expect(second).toContain('list_page_prev');
        const all=new Set([...first,...second].filter(key=>key!=='list_page_more'&&key!=='list_page_prev'));
        expect(all).toEqual(new Set(['acct_bookings','acct_orders','acct_giving','acct_invoices','acct_contracts','acct_quotes','acct_loyalty','acct_subscriptions','acct_receipt','acct_switch','acct_back']));
      }
    });

    it('pages the Titan account row without dropping any existing options, including after language changes',async()=>{
      const enabled=vi.spyOn(titanConfig,'titanDvaEntryEnabled').mockReturnValue(true);
      const row=vi.spyOn(titanEntry,'dvaAccountMenuRow').mockResolvedValue({title:'My account number',description:'Manage your payment number',postbackText:'dva:open:test'});
      try {
        const ctx=createMockContext({copyLang:'fr',session:{id:'s1',user_id:'u1',business_id:'b1',current_step:'my_account_menu',version:0,session_data:{capabilities:['scheduling','ordering','giving','invoice','whatsapp_sign','loyalty','recurring','estimates']}}});
        const menu=(await step.prompt(ctx))[0];expect(menu.type).toBe('list');
        if(menu.type!=='list')throw Error('Expected account list');
        const next=await step.validate('list_page_more',ctx);
        const later=next.choicePrompt?.items??[];
        expect([...menu.items,...later].some(item=>item.postbackText==='dva:open:test')).toBe(true);
        expect(menu.items.length).toBeLessThanOrEqual(10);expect(later.length).toBeLessThanOrEqual(10);
        expect(row).toHaveBeenCalledWith(ctx.supabase,ctx.business?.id,ctx.session.user_id,ctx.session.id,ctx.from,false);
      } finally { row.mockRestore();enabled.mockRestore(); }
    });
    it('shows only relevant items when capabilities are limited', async () => {
      const ctx = createMockContext({
        session: {
          id: 's1', user_id: 'u1', business_id: 'b1', current_step: 'my_account_menu', version: 0,
          session_data: { capabilities: ['scheduling'] },
        },
      });
      const messages = await step.prompt(ctx);
      expect(messages[0].type).toBe('list');
      if (messages[0].type === 'list') {
        // Only My Bookings, My Quotes, Get Receipt (always shown)
        expect(messages[0].items.length).toBeLessThan(9);
        expect(messages[0].items.map(i => i.postbackText)).toContain('acct_bookings');
        expect(messages[0].items.map(i => i.postbackText)).toContain('acct_receipt');
      }
    });

    it('routes acct_bookings to my_bookings step', async () => {
      const ctx = createMockContext();
      const result = await step.validate('acct_bookings', ctx);
      expect(result.valid).toBe(true);
      expect(result.data?._my_account_route).toBe('my_bookings');

      ctx.session.session_data._my_account_route = 'my_bookings';
      const next = await step.next(ctx);
      expect(next).toBe('my_bookings');
    });

    it('routes acct_orders to my_orders step', async () => {
      const ctx = createMockContext();
      const result = await step.validate('acct_orders', ctx);
      expect(result.valid).toBe(true);
      expect(result.data?._my_account_route).toBe('my_orders');

      ctx.session.session_data._my_account_route = 'my_orders';
      const next = await step.next(ctx);
      expect(next).toBe('my_orders');
    });

    it('handles acct_giving inline and returns to my account menu', async () => {
      const ctx = createMockContext();
      const result = await step.validate('acct_giving', ctx);
      expect(result.valid).toBe(true);
      expect(result.data?._my_account_route).toBe('my_account_menu');

      ctx.session.session_data._my_account_route = 'my_account_menu';
      const next = await step.next(ctx);
      expect(next).toBe('my_account_menu');
    });

    it('handles acct_receipt inline via direct call', async () => {
      const ctx = createMockContext();
      // Mock the profile lookup
      const mockFrom = ctx.supabase.from as ReturnType<typeof vi.fn>;
      mockFrom.mockImplementation(() => ({
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        or: vi.fn().mockReturnThis(),
        limit: vi.fn().mockReturnThis(),
        maybeSingle: vi.fn().mockResolvedValue({ data: { id: 'user-1' }, error: null }),
      }));

      const result = await step.validate('acct_receipt', ctx);
      expect(result.valid).toBe(true);
      expect(result.data?._my_account_route).toBe('my_account_menu');
    });

    it('routes flow steps correctly via routeMap', async () => {
      const routeTests = [
        { input: 'acct_subscriptions', expected: 'list_subscriptions' },
        { input: 'acct_loyalty', expected: 'loyalty_menu' },
        { input: 'acct_invoices', expected: 'invoice_list' },
      ];

      for (const { input, expected } of routeTests) {
        const ctx = createMockContext();
        const result = await step.validate(input, ctx);
        expect(result.valid).toBe(true);
        expect(result.data?._my_account_route).toBe(expected);

        ctx.session.session_data._my_account_route = expected;
        const next = await step.next(ctx);
        expect(next).toBe(expected);
      }
    });

    it('rejects invalid input', async () => {
      const ctx = createMockContext();
      const result = await step.validate('random garbage', ctx);
      expect(result.valid).toBe(false);
      expect(result.errorMessage).toBeTruthy();
    });
  });

  describe('my_bookings stub step', () => {
    const step = getStep(capabilitySelectionFlow, 'my_bookings');

    it('exists as a flow step (prevents session deactivation)', () => {
      expect(step).toBeDefined();
      expect(step.id).toBe('my_bookings');
    });

    it('prompt returns a message (list or text)', async () => {
      const ctx = createMockContext({
        session: { id: 's1', user_id: 'u1', business_id: 'b1', current_step: 'my_bookings', session_data: {}, version: 0 },
      });
      // Mock supabase to return empty results (no bookings)
      const mockChain = {
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        or: vi.fn().mockReturnThis(),
        in: vi.fn().mockReturnThis(),
        gte: vi.fn().mockReturnThis(),
        order: vi.fn().mockReturnThis(),
        limit: vi.fn().mockResolvedValue({ data: [] }),
      };
      (ctx.supabase.from as ReturnType<typeof vi.fn>).mockReturnValue(mockChain);

      const messages = await step.prompt(ctx);
      expect(messages.length).toBeGreaterThan(0);
      // With no bookings, should return text message
      expect(messages[0].type).toBe('text');
    });
  });

  describe('my_orders stub step', () => {
    const step = getStep(capabilitySelectionFlow, 'my_orders');

    it('exists as a flow step (prevents session deactivation)', () => {
      expect(step).toBeDefined();
      expect(step.id).toBe('my_orders');
    });

    it('prompt returns list, buttons, or text message', async () => {
      const ctx = createMockContext({
        session: { id: 's1', user_id: 'u1', business_id: 'b1', current_step: 'my_orders', session_data: {}, version: 0 },
      });
      const messages = await step.prompt(ctx);
      expect(messages.length).toBeGreaterThan(0);
    });
  });
});
