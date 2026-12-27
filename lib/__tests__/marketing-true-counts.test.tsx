// @vitest-environment jsdom
/** The numbers and claims on the About page, the blog and llms.txt match the app (Owner, 2026-12-26: "Change all 37 to the true versions"). */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';

vi.mock('@/components/marketing/CounterAnimation', () => ({ default: ({ target, suffix = '' }: { target: number; suffix?: string }) => <>{target}{suffix}</> }));

import AboutPage from '@/app/(marketing)/about/page';
import DpaPage from '@/app/(marketing)/dpa/page';
import { metadata as privacyMetadata } from '@/app/(marketing)/privacy/page';
import { BLOG_POSTS } from '@/app/(marketing)/blog/posts';
import { llmsText } from '@/app/llms.txt/content';
import { BUSINESS_CATEGORIES } from '@/lib/constants';
import { LANGUAGE_CATALOG } from '@/lib/bot/languages';
import { ALL_CAPABILITIES } from '@/shared/capabilities';

beforeEach(() => vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} unobserve() {} }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const blog = BLOG_POSTS.map((p) => p.content).join('\n');
const llms = llmsText(false, []);
const languages = LANGUAGE_CATALOG.filter((l) => l.certified).length;

describe('counts match the app', () => {
  it('About: business types and features', () => {
    render(<AboutPage />);
    const text = document.body.textContent!;
    expect(text).toContain(`${BUSINESS_CATEGORIES.length}Business Types`);
    expect(text).toContain(`${BUSINESS_CATEGORIES.length} business types, no coding`);
    const [, features] = text.match(/(\d+)\+Capabilities/)!;
    expect(ALL_CAPABILITIES.length).toBeGreaterThanOrEqual(Number(features));
  });

  it('blog and llms.txt: languages the bot really speaks', () => {
    expect(blog).toContain(`**${languages} languages**`);
    expect(llms).toContain(`**${languages} Languages**`);
    expect(llms).toContain(`natural language understanding in ${languages} languages`);
    expect(blog + llms).not.toMatch(/Twi|French/);
  });

  it('the trial covers most, not all, Pro and Premium features', () => {
    expect(blog + llms).not.toContain('free trial of all');
    expect(blog).toContain('14-day free trial of most Pro and Premium features');
  });

  it('no compliance claim, and SOC 2 belongs to our suppliers (Owner, 2026-12-27)', () => {
    render(<AboutPage />);
    expect(document.body.textContent).toContain('Tools to export and delete your data');
    expect(llms).toContain('Tools to export and delete your data');
    expect(llms).toContain('Hosted on SOC 2 certified providers');
    expect(document.body.textContent + blog + llms).not.toMatch(/GDPR|CCPA|NDPR|SOC 2 Type/);
  });

  it('legal pages: the two sentences exactly as approved (Owner, 2026-12-27)', () => {
    render(<DpaPage />);
    const dpa = document.body.textContent!.replace(/\s+/g, ' ');
    expect(dpa).toContain('Waaiio is hosted on SOC 2 certified providers. Where a provider’s terms allow it, Waaiio may share that provider’s audit report to help satisfy audit requirements.');
    expect(dpa).not.toMatch(/ISO 27001|Where Waaiio holds/);
    expect(privacyMetadata.description).toBe('How Waaiio collects, uses, stores, and protects personal information. Explains your rights under CCPA, GDPR, UK GDPR, NDPR, PIPEDA, and Ghana DPA.');
  });

  it('no made-up results or removed claims', () => {
    render(<AboutPage />);
    expect(document.body.textContent + blog + llms).not.toMatch(/2 billion|\d+% (more|fewer|of (booking|orders|customers|after))|5\+? hours|typically see|bank-grade|can.t be automated/i);
  });
});
