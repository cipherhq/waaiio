import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { readVerifyReportStatus, renderVerifyReportPrompt, submitVerifyReport, verifyReportLocation, verifyReportPlace } from '@/lib/genuine/report';

vi.mock('@/lib/genuine/crypto', () => ({ hashGenuinePhone: (phone: string) => `key:${phone}` }));
const identity = { businessId: 'c5a96f7c-25d8-4856-9ed0-7db5bd476928', eventId: '2d5f5fdd-2032-49b7-bb58-1397a400d707', from: '17062233974' };
function client(value: unknown, error: unknown = null) {
  const rpc = vi.fn().mockResolvedValue({ data: value, error });
  return { service: { rpc } as unknown as SupabaseClient, rpc };
}

describe('Verify event-bound report flow primitives', () => {
  it('validates raw place and geographic pin, preserving international text', () => {
    expect(verifyReportPlace('  Sample Mart, Yaba  ')).toBe('Sample Mart, Yaba');
    expect(verifyReportPlace('Àkójọ')).toBe('Àkójọ');
    expect(verifyReportPlace('')).toBeNull();
    expect(verifyReportPlace('X'.repeat(201))).toBeNull();
    expect(verifyReportPlace('shop\u0000')).toBeNull();
    expect(verifyReportLocation({ latitude: 6.5, longitude: 3.3 })).toEqual({ latitude: 6.5, longitude: 3.3 });
    expect(verifyReportLocation({ latitude: 91, longitude: 1 })).toBeNull();
    expect(verifyReportLocation({ latitude: 5, longitude: Infinity })).toBeNull();
  });
  it('only presents contact notice before the save step and offers an event-bound skip', () => {
    const context = { businessName: 'Testbiz', language: 'en' };
    expect(renderVerifyReportPrompt('place', identity.eventId, context)?.text).toContain('Testbiz may contact you on this number about your report.');
    expect(renderVerifyReportPrompt('location', identity.eventId, context)?.buttons).toEqual([{ id: `verify_report_skip:${identity.eventId}`, title: 'Skip' }]);
    expect(renderVerifyReportPrompt('thanks', identity.eventId, context)?.text).toBe('Thank you. Your report has been sent to Testbiz.');
    expect(renderVerifyReportPrompt('already', identity.eventId, context)?.text).toContain('already reported');
    expect(renderVerifyReportPrompt('thanks', 'unbound', context)).toBeNull();
  });
  it('routes a status check using tenant, event and canonical phone key, with no raw phone', async () => {
    const { service, rpc } = client('already');
    expect(await readVerifyReportStatus(service, identity)).toBe('already');
    expect(rpc).toHaveBeenCalledExactlyOnceWith('svc_genuine_report_status_654', {
      p_business_id: identity.businessId, p_event_id: identity.eventId, p_phone_key: 'key:+17062233974',
    });
  });
  it('submits only the same authorized identity, required place and optional pin', async () => {
    const { service, rpc } = client('created');
    expect(await submitVerifyReport(service, { ...identity, place: 'Yaba', location: null })).toBe('created');
    expect(rpc).toHaveBeenCalledExactlyOnceWith('svc_genuine_submit_report_654', {
      p_business_id: identity.businessId, p_event_id: identity.eventId, p_phone_key: 'key:+17062233974',
      p_reporter_phone: '+17062233974', p_shop_text: 'Yaba', p_location_lat: null, p_location_lng: null,
    });
  });
  it('denies malformed and unavailable identities, locations and unexpected authority responses', async () => {
    const { service, rpc } = client('something unexpected');
    expect(await readVerifyReportStatus(service, { ...identity, eventId: 'bad' })).toBe('unavailable');
    expect(await submitVerifyReport(service, { ...identity, place: 'Yaba', location: { latitude: 90.1, longitude: 0 } })).toBe('unavailable');
    expect(rpc).not.toHaveBeenCalled();
    expect(await readVerifyReportStatus(service, identity)).toBe('unavailable');
  });
});
