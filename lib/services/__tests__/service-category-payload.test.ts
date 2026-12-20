import { describe, expect, it } from 'vitest';
import { buildAiSetupServiceRow, buildGivingServicePayload, buildServicePayload, type ServiceFormInput } from '../payload-builders';

const base: ServiceFormInput = {
  businessId: 'b', name: 'Session', price: 100, price_is_variable: false, duration_minutes: 30,
  buffer_minutes: 0, deposit_amount: 10, status: 'active', sort_order: 0,
  billing_type: 'one_time', is_featured: false, requires_staff: false, staff_ids: [],
  allow_staff_selection: false, is_package: false, included_service_ids: [], quote_enabled: false, is_class: false,
};

describe('service category payload', () => {
  it('preserves category for callers omitting the field', () => {
    expect(buildServicePayload(base)).not.toHaveProperty('category');
    expect(buildServicePayload({ ...base, category: undefined })).not.toHaveProperty('category');
    expect(buildAiSetupServiceRow({ businessId: 'b', name: 'Haircut', price: 100, sortOrder: 0 })).not.toHaveProperty('category');
    expect(buildGivingServicePayload({ businessId: 'b', name: 'Giving', description: '', fixedAmount: true, price: 100, isRecurring: false, interval: 'monthly' })).not.toHaveProperty('category');
  });
  it.each([null, '', ' \t '])('explicit %s clears category', category => {
    expect(buildServicePayload({ ...base, category })).toHaveProperty('category', null);
  });
  it('trims outer spaces and accepts the 100-character limit', () => {
    expect(buildServicePayload({ ...base, category: '  Hair styling  ' }).category).toBe('Hair styling');
    expect(buildServicePayload({ ...base, category: 'x'.repeat(100) }).category).toBe('x'.repeat(100));
  });
  it('rejects an overlength category without silently changing it', () => {
    expect(() => buildServicePayload({ ...base, category: 'x'.repeat(101) })).toThrow('Category must be 100 characters or fewer.');
  });
});
