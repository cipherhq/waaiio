/**
 * #1723 F9, S6: FaqItem's opt-in "adaptive" tone adds dark-mode colours for the shop page,
 * while the default output (used by the marketing FAQ and delivery pages) stays byte-identical
 * to the component before this change.
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import FaqItem from '../FaqItem';

// Rendered from components/marketing/FaqItem.tsx as it was on main before #1723.
const BEFORE_WITH_PATH_OPEN = "<details open=\"\" class=\"group border-b border-[#ddd3f2]\"><summary class=\"flex min-h-[60px] cursor-pointer list-none items-center justify-between gap-4 py-4 text-lg font-semibold [&amp;::-webkit-details-marker]:hidden\">Q<span aria-hidden=\"true\" class=\"h-2.5 w-2.5 shrink-0 -translate-y-0.5 rotate-45 border-b-[2.5px] border-r-[2.5px] border-[#5b21b6] transition group-open:translate-y-0.5 group-open:-rotate-[135deg] motion-reduce:transition-none\"></span></summary><p class=\"mb-2 mt-1 w-fit rounded-lg bg-[#e9e0ff] px-3 py-[3px] text-[15px] font-semibold text-[#3d108f]\"><span class=\"sr-only\">In your dashboard: </span>P</p><p class=\"max-w-[68ch] text-pretty pb-5 text-[17px] leading-[1.6] text-[#3f3658]\">A</p></details>";
const BEFORE_PLAIN = "<details class=\"group border-b border-[#ddd3f2]\"><summary class=\"flex min-h-[60px] cursor-pointer list-none items-center justify-between gap-4 py-4 text-lg font-semibold [&amp;::-webkit-details-marker]:hidden\">Q<span aria-hidden=\"true\" class=\"h-2.5 w-2.5 shrink-0 -translate-y-0.5 rotate-45 border-b-[2.5px] border-r-[2.5px] border-[#5b21b6] transition group-open:translate-y-0.5 group-open:-rotate-[135deg] motion-reduce:transition-none\"></span></summary><p class=\"max-w-[68ch] text-pretty pb-5 text-[17px] leading-[1.6] text-[#3f3658]\">A</p></details>";

describe('FaqItem tone (#1723)', () => {
  it('the default tone renders exactly as before, with and without path and open', () => {
    expect(renderToStaticMarkup(<FaqItem q="Q" path="P" open>A</FaqItem>)).toBe(BEFORE_WITH_PATH_OPEN);
    expect(renderToStaticMarkup(<FaqItem q="Q">A</FaqItem>)).toBe(BEFORE_PLAIN);
    expect(renderToStaticMarkup(<FaqItem q="Q" tone="light">A</FaqItem>)).toBe(BEFORE_PLAIN);
  });

  it('the adaptive tone adds dark-mode classes for the divider, arrow and answer text', () => {
    const html = renderToStaticMarkup(<FaqItem q="Q" tone="adaptive">A</FaqItem>);
    expect(html).toContain('dark:border-gray-800');
    expect(html).toContain('dark:border-[#c4b5fd]');
    expect(html).toContain('dark:text-gray-300');
    // Still a native details/summary, closed by default.
    expect(html.startsWith('<details class=')).toBe(true);
    expect(html).toContain('<summary');
  });
});
