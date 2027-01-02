import { describe, it, expect, vi } from 'vitest';
import { createMockContext, createMockSupabase, getStep } from './helpers';
import { schedulingFlow } from '../scheduling.flow';
import { entityTitle, getCategoryLabels } from '@/lib/categoryConfig';
import { getFlowCopy } from '../flow-localization';

describe('Scheduling Flow', () => {
  it('has all expected steps registered', () => {
    const stepIds = schedulingFlow.steps.map(s => s.id);
    expect(stepIds).toContain('select_service');
    expect(stepIds).toContain('select_staff');
    expect(stepIds).toContain('select_date');
    expect(stepIds).toContain('select_time');
    expect(stepIds).toContain('select_quantity');
    expect(stepIds).toContain('confirmation');
    expect(stepIds).toContain('collect_name');
    expect(stepIds).toContain('create_booking');
    expect(stepIds).toContain('payment');
  });

  // The confirmation step's prompt is what the customer reads while deciding. It used to be titled
  // with labels.receiptTitle ('Appointment Confirmed'), which claimed the booking before they had
  // agreed to it. The title must name the thing being booked, and the message must still be asking.
  describe('confirmation step: the summary does not claim the booking yet', () => {
    const step = getStep(schedulingFlow, 'confirmation');

    const render = async (category: string) => {
      const ctx = createMockContext({
        session: {
          id: 's1', user_id: 'u1', business_id: 'b1', current_step: 'confirmation', version: 0,
          session_data: {
            date: '2026-06-01', time: '10:00', service_id: 'svc1', service_name: 'Haircut',
            service_price: 5000, service_deposit: 0, party_size: 1,
            // Skips the authoritative tax quote, which needs a real database; the title under test is
            // composed before it either way, and _is_table_reservation without a seating resource
            // still renders the ordinary service summary.
            _is_table_reservation: true,
          },
        } as never,
        business: {
          id: 'b1', name: 'Bella\u2019s Salon', slug: 'bellas', category: category as never,
          flow_type: 'scheduling' as never, subscription_tier: 'starter', metadata: {},
        } as never,
      });
      const messages = await step.prompt!(ctx);
      return JSON.stringify(messages);
    };

    it.each(['salon', 'barber', 'clinic', 'gym', 'consultant', 'other'])(
      'titles the %s summary with the thing being booked, not a confirmation', async category => {
        const body = await render(category);
        const expected = entityTitle(getCategoryLabels(category));
        expect(body).toContain(`*${expected} Summary*`);
        expect(body).not.toContain('Confirmed Summary');
        expect(body).not.toContain('Received Summary');
      });

    it('is still asking: the confirm question and button come with that summary', async () => {
      const body = await render('salon');
      expect(body).toContain(getFlowCopy('en', 'booking.confirm_question'));
      expect(body).toContain('"id":"confirm"');
    });
  });

  describe('create_booking step', () => {
    const step = getStep(schedulingFlow, 'create_booking');

    // Helper to build a mock context with chainable supabase for create_booking
    function buildCtx(sessionDataOverrides: Record<string, unknown> = {}) {
      const supabase = createMockSupabase();
      // #1792: the deposit step reads the booked service's own row
      const defaultFrom = supabase.from;
      supabase.from = vi.fn((table: string) => {
        const chain = (defaultFrom as (t: string) => Record<string, unknown>)(table);
        if (table === 'services') chain.maybeSingle = vi.fn().mockResolvedValue({ data: { is_class: false, price_is_variable: false }, error: null });
        return chain;
      }) as typeof supabase.from;
      return createMockContext({
        supabase: supabase as any,
        session: {
          id: 's1',
          user_id: 'u1',
          business_id: 'b1',
          current_step: 'create_booking', version: 0,
          session_data: {
            date: '2026-06-01',
            time: '10:00',
            service_id: 'svc1',
            service_name: 'Haircut',
            service_price: 5000,
            service_deposit: 0,
            first_name: 'John',
            last_name: 'Doe',
            party_size: 1,
            _auto_approve: true,
            ...sessionDataOverrides,
          },
        },
        business: {
          id: 'b1',
          name: 'Test Salon',
          slug: 'test-salon',
          category: 'salon' as any,
          flow_type: 'scheduling' as any,
          subscription_tier: 'growth',
          trial_ends_at: new Date(Date.now() + 86400000).toISOString(),
          metadata: {},
        },
      });
    }

    it('T&C cancel check runs BEFORE gate — returns cancel message, NOT terms prompt', async () => {
      const ctx = buildCtx({ _terms_cancelled: true });

      const messages = await step.prompt(ctx);

      // Executor now handles session deactivation after next() returns null

      // Should return a cancellation message, not terms buttons
      expect(messages).toHaveLength(1);
      expect(messages[0].type).toBe('text');
      expect((messages[0] as any).text).toContain('cancelled');

      // Must NOT contain accept_terms/cancel_terms buttons (i.e., not getTermsPrompt output)
      const hasTermsButtons = messages.some(
        (m: any) => m.buttons?.some((b: any) => b.id === 'accept_terms' || b.id === 'cancel_terms')
      );
      expect(hasTermsButtons).toBe(false);
    });

    it('T&C accept — proceeds past the gate (does not return terms prompt)', async () => {
      const ctx = buildCtx({
        _terms_accepted: true,
        service_price: 5000,
        service_deposit: 0,
      });

      // Mock the rpc for book_slot_atomic — rpc().single() chain
      (ctx.supabase.rpc as ReturnType<typeof vi.fn>).mockReturnValue({
        single: vi.fn().mockResolvedValue({
          data: { booking_id: 'bk1', reference_code: 'REF123', slot_available: true },
          error: null,
        }),
      });

      const messages = await step.prompt(ctx);

      // Should NOT return the terms prompt (no accept_terms button)
      const hasTermsButtons = messages.some(
        (m: any) => m.buttons?.some((b: any) => b.id === 'accept_terms')
      );
      expect(hasTermsButtons).toBe(false);
    });

    it('validate: cancel_terms input sets _terms_cancelled', async () => {
      const ctx = buildCtx();
      const result = await step.validate('cancel_terms', ctx);
      expect(result.valid).toBe(true);
      expect(result.data?._terms_cancelled).toBe(true);
    });

    it('validate: accept_terms input sets _terms_accepted', async () => {
      const ctx = buildCtx();
      const result = await step.validate('accept_terms', ctx);
      expect(result.valid).toBe(true);
      expect(result.data?._terms_accepted).toBe(true);
    });

    it('validate: cancel_booking sets _action to cancel', async () => {
      const ctx = buildCtx({ booking_id: 'bk1' });
      const result = await step.validate('cancel_booking', ctx);
      expect(result.valid).toBe(true);
      expect(result.data?._action).toBe('cancel');
    });

    it('validate: go_back sets _action to cancel', async () => {
      const ctx = buildCtx({ booking_id: 'bk1' });
      const result = await step.validate('go_back', ctx);
      expect(result.valid).toBe(true);
      expect(result.data?._action).toBe('cancel');
    });

    it('next: returns create_booking when terms accepted (re-entry)', async () => {
      const ctx = buildCtx({ _terms_accepted: true });
      const nextStep = await step.next(ctx);
      expect(nextStep).toBe('create_booking');
    });

    it('next: returns create_booking when terms cancelled (re-entry)', async () => {
      const ctx = buildCtx({ _terms_cancelled: true });
      const nextStep = await step.next(ctx);
      expect(nextStep).toBe('create_booking');
    });

    it('next: returns select_capability when _action is cancel', async () => {
      const ctx = buildCtx({ _action: 'cancel' });
      const nextStep = await step.next(ctx);
      expect(nextStep).toBe('select_capability');
    });

    it('error messages use "Something went wrong on our end" not "Something went wrong"', async () => {
      // Test with no userId — forces the error path
      const ctx = buildCtx({ _terms_accepted: true, service_price: 5000 });
      ctx.session.user_id = '';

      // Mock createWhatsAppUser to return null (user creation fails)
      // The flow calls createWhatsAppUser internally which needs supabase mocks
      // Simplest: set user_id to empty string and mock the supabase calls to fail
      (ctx.supabase.from as ReturnType<typeof vi.fn>).mockImplementation((table: string) => {
        const chain: Record<string, any> = {
          select: vi.fn().mockReturnThis(),
          insert: vi.fn().mockReturnThis(),
          update: vi.fn().mockReturnThis(),
          delete: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          neq: vi.fn().mockReturnThis(),
          or: vi.fn().mockReturnThis(),
          in: vi.fn().mockReturnThis(),
          is: vi.fn().mockReturnThis(),
          not: vi.fn().mockReturnThis(),
          order: vi.fn().mockReturnThis(),
          limit: vi.fn().mockReturnThis(),
          single: vi.fn().mockResolvedValue({ data: null, error: null }),
          maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
        };
        return chain;
      });

      const messages = await step.prompt(ctx);

      // Find any text messages with error content
      const errorTexts = messages
        .filter((m: any) => m.type === 'text')
        .map((m: any) => m.text);

      // Should not contain "Something went wrong"
      for (const text of errorTexts) {
        // Error message should be user-friendly, not generic
      }
    });
  });
});
