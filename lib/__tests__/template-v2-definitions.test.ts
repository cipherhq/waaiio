import { readFileSync, readdirSync, statSync } from 'fs';
import { join, relative } from 'path';
import { describe, expect, it } from 'vitest';
import { TEMPLATE_V2_DEFINITIONS, chooseTemplateVersion, getTemplateV2, type TemplateV2Component } from '@/lib/channels/template-v2-definitions';
import { SHARED_APPROVED_TEMPLATE_REFERENCE } from '@/lib/channels/shared-approved-template-reference';
import { WAAIIO_TEMPLATES } from '@/lib/channels/provision-templates';
import { REQUIRED_TEMPLATES } from '@/lib/channels/capability-template-definitions';
import { PROMO_TEMPLATE_CONTRACTS } from '@/lib/promotions/template-contracts';
import { buildMerchantLink } from '@/lib/url';

const ROOT = join(__dirname, '..', '..');
const MODULE = 'lib/channels/template-v2-definitions.ts';
const THIS_TEST = 'lib/__tests__/template-v2-definitions.test.ts';

type Def = { name: string; language: string; category: string; components: readonly TemplateV2Component[] };

/** The v1 live definitions, read from where each is defined today. */
function sourceBody(file: string, pattern: RegExp): string {
  const m = readFileSync(join(ROOT, file), 'utf8').match(pattern);
  if (!m) throw new Error(`v1 body not found in ${file}`);
  return m[1];
}
function v1Of(name: string): Def {
  const shared = (SHARED_APPROVED_TEMPLATE_REFERENCE as unknown as Def[]).find(t => t.name === name);
  if (shared) return shared;
  const own = (WAAIIO_TEMPLATES as unknown as Def[]).find(t => t.name === name);
  if (own) return own;
  const promo = PROMO_TEMPLATE_CONTRACTS[name] as unknown as Def | undefined;
  if (promo) return promo;
  if (name === 'delivery_status_track_v1') {
    return { name, language: 'en_US', category: 'UTILITY', components: [
      { type: 'BODY', text: sourceBody('lib/rider-dispatch/customer-handover.ts', /name: 'delivery_status_track_v1'[\s\S]*?type: 'BODY', text: '([^']+)'/) },
      { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Track' }] },
    ] };
  }
  if (name === 'titan_dva_account_ready_v1') {
    return { name, language: 'en_US', category: 'UTILITY', components: [
      { type: 'BODY', text: sourceBody('lib/payments/titan-dva/ready-notice.ts', /DVA_READY_BODY = '([^']+)'/) },
      { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Open shop', url: buildMerchantLink('{{1}}') }] },
    ] };
  }
  throw new Error(`no v1 definition for ${name}`);
}

const body = (d: { components: readonly TemplateV2Component[] }) => d.components.find(c => c.type === 'BODY')?.text ?? '';
const others = (d: { components: readonly TemplateV2Component[] }) =>
  d.components.filter(c => c.type !== 'BODY').map(c => ({ type: c.type, format: c.format, text: c.text, buttons: c.buttons?.map(b => ({ type: b.type, text: b.text, url: b.url })) }));
const placeholders = (text: string) => (text.match(/\{\{\d+\}\}/g) ?? []).sort();
/**
 * The words alone: emoji (flag letters too), variation selectors and layout whitespace removed. A labelled
 * line ("🔑 Claim reference: {{4}}") drops the full stop after its placeholder, so that
 * one stop is ignored too; every word must still match.
 */
const words = (text: string) => text.replace(/[\p{Extended_Pictographic}\p{Regional_Indicator}\uFE0F\u2139]/gu, '')
  .replace(/(\{\{\d+\}\})\./g, '$1').replace(/\s+/g, ' ').trim();

describe('template _v2 definitions (inert, message-style category B)', () => {
  it('has one v2 per audited customer-facing template, with unique new names', () => {
    const names = TEMPLATE_V2_DEFINITIONS.map(d => d.name);
    expect(new Set(names).size).toBe(names.length);
    expect(TEMPLATE_V2_DEFINITIONS.map(d => d.v1).sort()).toEqual([
      'business_event', 'business_promotion', 'business_reminder', 'business_update', 'delivery_completed',
      'delivery_on_the_way', 'delivery_status_track_v1', 'document_signature_request', 'feedback_request',
      'order_status_update', 'promo_fulfillment_status_v1', 'promo_pickup_verification_v2', 'promo_winner_status_v1',
      'rider_invite', 'titan_dva_account_ready_v1', 'waaiio_event_invite', 'waaiio_party_invite_v1',
    ]);
    for (const d of TEMPLATE_V2_DEFINITIONS) expect(d.name).not.toBe(d.v1);
  });

  for (const d of TEMPLATE_V2_DEFINITIONS) {
    it(`${d.name} keeps ${d.v1}'s language, category, header, footer, buttons, placeholders and words`, () => {
      const v1 = v1Of(d.v1);
      expect(d.language).toBe(v1.language);
      expect(d.category).toBe(v1.category);
      expect(others(d)).toEqual(others(v1));
      expect(placeholders(body(d))).toEqual(placeholders(body(v1)));
      expect(words(body(d))).toBe(words(body(v1)));
      expect(body(d)).not.toBe(body(v1));
      // Meta refuses a body that starts or ends with a placeholder.
      expect(body(d)).not.toMatch(/^\s*\{\{\d+\}\}|\{\{\d+\}\}\s*$/);
    });
  }

  it('is read by nothing: no source file anywhere in the repository imports the module', () => {
    const hits: string[] = [];
    // Every top-level folder and root file (admin/, hooks/, shared/, middleware.ts, ...),
    // skipping only dependencies, dot-folders (worktrees, build output) and machine output.
    const SKIP = new Set(['node_modules', 'coverage', 'test-results', 'playwright-report', 'graphify-out', 'artifacts']);
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        if (SKIP.has(entry) || entry.startsWith('.')) continue;
        const path = join(dir, entry);
        if (statSync(path).isDirectory()) { walk(path); continue; }
        if (!/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(entry)) continue;
        const rel = relative(ROOT, path);
        if (rel === MODULE || rel === THIS_TEST) continue;
        if (readFileSync(path, 'utf8').includes('template-v2-definitions')) hits.push(rel);
      }
    };
    walk(ROOT);
    expect(hits).toEqual([]);
  });

  it('no provisioning list or shared reference contains a v2 name, so nothing is submitted to Meta', () => {
    const v2Names = new Set(TEMPLATE_V2_DEFINITIONS.map(d => d.name));
    const listed = [
      ...WAAIIO_TEMPLATES.map(t => t.name),
      ...Object.values(REQUIRED_TEMPLATES).flat().map(t => t.name),
      ...Object.keys(PROMO_TEMPLATE_CONTRACTS),
      ...Object.values(PROMO_TEMPLATE_CONTRACTS).map(t => t.name),
      ...SHARED_APPROVED_TEMPLATE_REFERENCE.map(t => t.name),
    ];
    expect(listed.filter(n => v2Names.has(n))).toEqual([]);
  });
});

describe('chooseTemplateVersion', () => {
  const inv = (status: string | null, name = 'business_update_v2', language = 'en_US') => [{ name, language, status }];

  it('sends v2 only when v2 is APPROVED on that account in the same language', () => {
    expect(chooseTemplateVersion('business_update', 'en_US', inv('APPROVED'))).toBe('business_update_v2');
  });

  it.each(['PENDING', 'REJECTED', 'PAUSED', 'DISABLED', 'IN_APPEAL', null])('keeps v1 while v2 is %s', status => {
    expect(chooseTemplateVersion('business_update', 'en_US', inv(status))).toBe('business_update');
  });

  it('keeps v1 when v2 is missing, in another language, or only the v1 is approved', () => {
    expect(chooseTemplateVersion('business_update', 'en_US', [])).toBe('business_update');
    expect(chooseTemplateVersion('business_update', 'en_US', inv('APPROVED', 'business_update_v2', 'en'))).toBe('business_update');
    expect(chooseTemplateVersion('business_update', 'fr', inv('APPROVED', 'business_update_v2', 'fr'))).toBe('business_update');
    expect(chooseTemplateVersion('business_update', 'en_US', inv('APPROVED', 'business_update'))).toBe('business_update');
  });

  it('keeps any template without a v2 unchanged, and never picks another template\'s v2', () => {
    expect(chooseTemplateVersion('booking_confirmation', 'en_US', inv('APPROVED'))).toBe('booking_confirmation');
    expect(chooseTemplateVersion('business_event', 'en_US', inv('APPROVED'))).toBe('business_event');
    expect(getTemplateV2('booking_confirmation')).toBeUndefined();
  });

  it('maps an already-versioned name to the next version', () => {
    expect(chooseTemplateVersion('promo_pickup_verification_v2', 'en_US', inv('APPROVED', 'promo_pickup_verification_v3'))).toBe('promo_pickup_verification_v3');
  });
});
