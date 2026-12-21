import { describe, expect, it, vi } from 'vitest';
import type { MessageTemplate } from '@/lib/channels/meta-cloud';
import { observeTemplateReadiness, readCompleteTemplateInventory } from '@/lib/channels/template-inventory';
import { WAAIIO_TEMPLATES } from '@/lib/channels/provision-templates';
import { SHARED_APPROVED_TEMPLATE_REFERENCE } from '@/lib/channels/shared-approved-template-reference';

vi.hoisted(() => { process.env.WHATSAPP_CONTRACT_TEMPLATE = 'custom_sign_alias'; });

function observed(definition: unknown, id: string, overrides: Partial<MessageTemplate> = {}): MessageTemplate {
  return { ...(structuredClone(definition) as MessageTemplate), id, status: 'APPROVED', ...overrides };
}
const custom = (id: string, name = id): MessageTemplate => ({
  id, name, language: 'en_US', category: 'UTILITY', status: 'APPROVED', components: [{ type: 'BODY', text: 'Custom.' }],
});

describe('complete template inventory', () => {
  it('follows an opaque cursor with the same client and caller signal', async () => {
    const controller = new AbortController();
    const getTemplates = vi.fn().mockResolvedValueOnce({ data: [custom('one')], paging: { next: 'opaque', cursors: { after: 'a+b' } } })
      .mockResolvedValueOnce({ data: [custom('two')] });
    expect(await readCompleteTemplateInventory({ getTemplates }, controller.signal)).toEqual([custom('one'), custom('two')]);
    expect(getTemplates).toHaveBeenCalledTimes(2);
    expect(getTemplates.mock.calls[1][0]).toMatchObject({ after: 'a+b', signal: controller.signal });
  });

  it.each([
    { data: null }, { data: [null] }, { data: [custom('one'), custom('one', 'different')] },
    { data: [{ ...custom('one'), components: [null] }] }, { data: [custom('one')], paging: 'malformed' },
    { data: [custom('one')], paging: { next: 'opaque', cursors: { after: 123 } } },
    { data: [custom('one', 'same'), custom('two', 'same')] },
    { data: [custom('one')], paging: { next: 'opaque', cursors: {} } },
    { data: [], paging: { next: 'opaque', cursors: { after: 'more' } } },
  ])('rejects incomplete or ambiguous provider inventory (%o)', async page => {
    const getTemplates = vi.fn().mockResolvedValue(page);
    await expect(readCompleteTemplateInventory({ getTemplates }, new AbortController().signal)).rejects.toThrow();
  });

  it('rejects repeated cursors and previously returned identities across pages', async () => {
    const getTemplates = vi.fn().mockResolvedValueOnce({ data: [custom('one')], paging: { next: 'opaque', cursors: { after: 'cursor' } } })
      .mockResolvedValueOnce({ data: [custom('two')], paging: { next: 'opaque', cursors: { after: 'cursor' } } });
    await expect(readCompleteTemplateInventory({ getTemplates }, new AbortController().signal)).rejects.toThrow('pagination');
    const duplicate = vi.fn().mockResolvedValueOnce({ data: [custom('one')], paging: { next: 'opaque', cursors: { after: 'cursor' } } })
      .mockResolvedValueOnce({ data: [custom('two', 'one')] });
    await expect(readCompleteTemplateInventory({ getTemplates: duplicate }, new AbortController().signal)).rejects.toThrow('Ambiguous');
  });

  it('bounds pagination and aborts before starting another provider read', async () => {
    let page = 0;
    const getTemplates = vi.fn().mockImplementation(async () => ({ data: [custom(String(++page))], paging: { next: 'opaque', cursors: { after: String(page) } } }));
    await expect(readCompleteTemplateInventory({ getTemplates }, new AbortController().signal)).rejects.toThrow('page limit');
    expect(getTemplates).toHaveBeenCalledTimes(20);
    const controller = new AbortController();
    const aborted = vi.fn().mockImplementation(async () => {
      controller.abort();
      return { data: [custom('first')], paging: { next: 'opaque', cursors: { after: 'next' } } };
    });
    await expect(readCompleteTemplateInventory({ getTemplates: aborted }, controller.signal)).rejects.toThrow();
    expect(aborted).toHaveBeenCalledTimes(1);
  });

  it('propagates failed pages and does not fetch after cancellation', async () => {
    const getTemplates = vi.fn().mockRejectedValue(new Error('provider unavailable'));
    await expect(readCompleteTemplateInventory({ getTemplates }, new AbortController().signal)).rejects.toThrow('provider unavailable');
    const controller = new AbortController();
    controller.abort();
    getTemplates.mockClear();
    await expect(readCompleteTemplateInventory({ getTemplates }, controller.signal)).rejects.toThrow();
    expect(getTemplates).not.toHaveBeenCalled();
  });
});

describe('read-only variant observations', () => {
  const legacy = WAAIIO_TEMPLATES.find(t => t.name === 'order_status_update')!;
  const approved = SHARED_APPROVED_TEMPLATE_REFERENCE.find(t => t.name === 'order_status_update')!;

  it('distinguishes working legacy definitions from the observed shared approved long shape', () => {
    const legacyObserved = observeTemplateReadiness([observed(legacy, 'legacy')]);
    expect(legacyObserved.rows[0]).toMatchObject({ providerStatus: 'APPROVED', contractMatch: 'matching_definition', matches: ['legacy_definition'] });
    const full = observeTemplateReadiness([observed(approved, 'full')]);
    expect(full.rows[0]).toMatchObject({ providerStatus: 'APPROVED', contractMatch: 'matching_definition', matches: ['capability_definition', 'shared_approved_reference'] });
    expect(full.missing).not.toEqual(expect.arrayContaining([expect.objectContaining({ name: approved.name })]));
  });

  it('retains actual provider status, locale and shape including an incompatible approved variant', () => {
    const different = observed(legacy, 'different', { category: 'MARKETING' });
    const pending = observed(approved, 'pending', { status: 'PENDING' });
    const rejected = observed(legacy, 'reject', { status: 'REJECTED' });
    expect(observeTemplateReadiness([different]).rows[0]).toMatchObject({ providerStatus: 'APPROVED', contractMatch: 'different_definition', matches: [] });
    expect(observeTemplateReadiness([pending]).rows[0]).toMatchObject({ providerStatus: 'PENDING', contractMatch: 'matching_definition' });
    expect(observeTemplateReadiness([rejected]).rows[0]).toMatchObject({ providerStatus: 'REJECTED', contractMatch: 'matching_definition' });
    const otherLocale = observed(legacy, 'other', { language: 'fr' });
    expect(observeTemplateReadiness([otherLocale]).missing).toContainEqual(expect.objectContaining({ name: legacy.name, language: 'en_US' }));
  });

  it('compares body/header/footer/button contract and named vs positional distinction', () => {
    const sign = SHARED_APPROVED_TEMPLATE_REFERENCE.find(t => t.name === 'document_signature_request')!;
    expect(observeTemplateReadiness([observed(sign, 'sig')]).rows[0].matches).toContain('shared_approved_reference');
    const changed = observed(sign, 'changed');
    changed.components.find(c => c.type === 'BUTTONS')!.buttons![0].url = 'https://example.test/{{1}}';
    expect(observeTemplateReadiness([changed]).rows[0].contractMatch).toBe('different_definition');
    expect(observeTemplateReadiness([observed(sign, 'named', { parameter_format: 'NAMED' })]).rows[0].contractMatch).toBe('different_definition');
  });

  it('preserves the configured sign alias and excludes platform-only templates from expected dedicated coverage', () => {
    const { missing } = observeTemplateReadiness([]);
    expect(missing).toContainEqual(expect.objectContaining({ name: 'custom_sign_alias', expectedFrom: ['capability_definition'] }));
    expect(missing).toContainEqual(expect.objectContaining({ name: 'document_signature_request' }));
    expect(missing.map(x => x.name)).not.toContain('waaiio_login_otp');
    expect(missing.map(x => x.name)).not.toContain('waaiio_order_alert_v1');
  });
});
