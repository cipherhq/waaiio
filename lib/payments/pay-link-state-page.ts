import { NextResponse } from 'next/server';
import type { PayLinkState } from '@/lib/payments/pay-link-state';

// Wording for a pay link that does not open. {biz} is the business name.
// It never says whether money was taken, and shows no customer, amount or reference.
function wording(s: PayLinkState): { heading: string; text: string } {
  switch (s.state) {
    case 'already_paid':
      return { heading: 'This link has been paid', text: "Please don't pay again. If your confirmation hasn't arrived, contact {biz}." };
    case 'paid_another_way':
      return {
        heading: `This ${s.thing} has already been paid`,
        text: "It was paid another way, so this link no longer opens. Please don't pay again. If you paid here too, contact {biz}.",
      };
    case 'timed_out':
      return {
        heading: 'This payment link has timed out',
        text: "The time to pay for this order ran out. If you've already paid, please don't pay again and contact {biz}. If not, you can order again in your WhatsApp chat.",
      };
    case 'stripe_timed_out':
      return {
        heading: 'This payment link has timed out',
        text: "If you've already paid, please don't pay again. Contact {biz} for help or a new link.",
      };
    case 'closed':
      return {
        heading: `This ${s.thing} is closed`,
        text: "This link no longer opens. If you've already paid, please don't pay again and contact {biz}.",
      };
    case 'refunded':
      return { heading: 'This payment was refunded', text: 'If you have a question, contact {biz}.' };
  }
}

/** One small static page, so there is no second address, no app script and no analytics. */
export function payLinkStatePage(
  { state, businessName, whiteLabel }: { state: PayLinkState; businessName: string; whiteLabel: boolean },
): NextResponse {
  const { heading, text } = wording(state);
  const name = `<strong>${esc(businessName)}</strong>`;
  const body = esc(text).split('{biz}').join(name);
  const footer = whiteLabel ? '' : '<p class="f">Powered by Waaiio</p>';
  const html = '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
    // Also in the page: the site's middleware sets its own Referrer-Policy header on every answer
    + `<meta name="robots" content="noindex"><meta name="referrer" content="no-referrer"><title>${esc(heading)}</title><style>`
    + '*{margin:0;padding:0;box-sizing:border-box}'
    + 'body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#f9fafb;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:16px;text-align:center}'
    + 'main{max-width:24rem;width:100%;overflow-wrap:anywhere}h1{color:#111827;font-size:24px;line-height:1.33}'
    + 'p{color:#4b5563;font-size:16px;line-height:1.6;margin-top:12px}.f{color:#6b7280;font-size:12px;margin-top:16px}'
    + `</style></head><body><main><h1>${esc(heading)}</h1><p>${body}</p>${footer}</main></body></html>`;
  return new NextResponse(html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

function esc(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');
}
