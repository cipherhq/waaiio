/**
 * The shared email layout (E1/E2). Kept free of server-only imports so that modules a browser
 * bundle can reach (e.g. own-number notices via the channel resolver) may wrap their emails.
 */
import { esc } from './escape';
import { PLATFORM_EMAIL_MARKER } from './sender-marker';

const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com';

export interface EmailWrapperLabels {
  footer: string;
  tagline: string;
  htmlLang: string;
}

export const DEFAULT_WRAPPER_LABELS: EmailWrapperLabels = {
  footer: 'All rights reserved.',
  tagline: 'Automate your business with WhatsApp',
  htmlLang: 'en',
};


export interface WrapOptions {
  businessName?: string;
  logoUrl?: string;
  whitelabel?: boolean;
  wrapperLabels?: EmailWrapperLabels;
  /** A shop's email even when its name is unknown: shop look (no Waaiio logo), no support@ Reply-To. */
  shopEmail?: boolean;
  /**
   * Platform emails only: which reason line ends the footer. 'account' (default) for account
   * holders; 'invited' for people who may have no account (demo replies, team and reseller
   * invites); 'none' for Waaiio's own internal inbox. Shop emails never carry a reason line.
   */
  whyLine?: 'account' | 'invited' | 'none';
}

// Brand (Owner-approved design, 2026-12-10): purple for actions, orange accent rule, WhatsApp green.
export const BRAND = { purple: '#6C2BD9', orange: '#F59E0B', green: '#25D366', ink: '#1b1724', text: '#3d3747', muted: '#7a7386', line: '#eeeaf3', page: '#f4f2f8' } as const;
/** 280×62 PNG on white (readable in dark-mode clients), shown at 140 px. */
export const EMAIL_LOGO_URL = `${appUrl}/email/waaiio-logo.png`;
export const SUPPORT_EMAIL = 'support@waaiio.com';
/** Owner-approved 2026-12-10: footer reason line on platform (Waaiio → account holder) emails only. */
export const WHY_YOU_GOT_THIS = "You get this email because you have a Waaiio account. Security emails can't be turned off.";
/** Owner-approved 2026-12-11 ("Separate line"): platform emails to people who may have no account. */
export const WHY_YOU_GOT_THIS_INVITED = 'You get this email because you asked us to contact you or were invited to Waaiio.';

/**
 * One layout for every email, in three looks:
 * - platform (no businessName): Waaiio logo header;
 * - shop-branded (businessName): the shop's name (and logo) with "via Waaiio";
 * - white-label (whitelabel: true): the shop's name only, no Waaiio branding anywhere.
 * A shop email with no name (shopEmail: true) gets a plain header, never the platform look.
 * Tables and inline styles only, single 600px column, so Gmail, Outlook and phones agree.
 */
export function wrap(body: string, opts?: WrapOptions): string {
  const biz = opts?.businessName ? esc(opts.businessName) : '';
  // A shop's logo: only an https URL, escaped for the attribute.
  const logo = opts?.logoUrl && /^https:\/\//i.test(opts.logoUrl) ? esc(opts.logoUrl) : '';
  const wl = opts?.whitelabel === true;
  const shop = !!biz || opts?.shopEmail === true;
  const whyLine = opts?.whyLine ?? 'account';
  const why = whyLine === 'none' ? '' : whyLine === 'invited' ? WHY_YOU_GOT_THIS_INVITED : WHY_YOU_GOT_THIS;

  const headerContent = !biz && shop
    ? ''
    : biz
    ? `<table role="presentation" cellpadding="0" cellspacing="0" width="100%"><tr>
        ${logo ? `<td style="width:40px;padding-right:12px"><img src="${logo}" width="36" height="36" style="border-radius:8px;display:block" alt="${biz}" /></td>` : ''}
        <td style="font-size:17px;font-weight:700;color:${BRAND.ink}">${biz}</td>
        ${wl ? '' : `<td style="text-align:right;font-size:12px;color:${BRAND.muted};white-space:nowrap">via <span style="color:${BRAND.purple};font-weight:700">Waaiio</span></td>`}
      </tr></table>`
    : `<img src="${EMAIL_LOGO_URL}" width="140" height="31" alt="Waaiio" style="display:block;border:0;outline:none;text-decoration:none;height:31px;width:140px" />`;

  const WL = opts?.wrapperLabels || DEFAULT_WRAPPER_LABELS;
  return `<!DOCTYPE html>
<html lang="${esc(WL.htmlLang)}">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
${shop ? '' : PLATFORM_EMAIL_MARKER}
<title>${biz || (shop ? '' : 'Waaiio')}</title>
</head>
<body style="margin:0;padding:0;background:${BRAND.page};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;-webkit-text-size-adjust:100%">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${BRAND.page};padding:24px 12px">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border-radius:12px;overflow:hidden">
  <!-- Header -->
  <tr>
    <td style="background:#ffffff;padding:22px 28px 16px;border-bottom:3px solid ${BRAND.orange}">
      ${headerContent}
    </td>
  </tr>
  <!-- Body -->
  <tr>
    <td style="padding:28px 28px 20px">
      ${body}
    </td>
  </tr>
  <!-- Footer -->
  ${wl ? '' : `<tr>
    <td style="padding:18px 28px 24px;border-top:1px solid ${BRAND.line};text-align:center">
      <p style="margin:0;font-size:12px;line-height:1.5;color:${BRAND.muted}">
        &copy; ${new Date().getFullYear()} Waaiio Inc. ${esc(WL.footer)}
      </p>
      <p style="margin:4px 0 0;font-size:12px;line-height:1.5;color:${BRAND.muted}">
        ${esc(WL.tagline)}
      </p>
      ${shop ? '' : `${why ? `<p style="margin:4px 0 0;font-size:12px;line-height:1.5;color:${BRAND.muted}">
        ${esc(why)}
      </p>` : ''}
      <p style="margin:4px 0 0;font-size:12px;line-height:1.5;color:${BRAND.muted}">
        Waaiio &middot; waaiio.com &middot; ${SUPPORT_EMAIL}
      </p>`}
    </td>
  </tr>`}
</table>
</td></tr>
</table>
</body>
</html>`;
}
