// ─── App URL ──────────────────────────────────────────────────────

const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com';

// Slice 5B: import email localization
import {
  DEFAULT_BOOKING_LABELS, DEFAULT_TICKET_LABELS, DEFAULT_DONATION_LABELS, DEFAULT_INVOICE_LABELS,
  DEFAULT_REMINDER_LABELS, DEFAULT_PAYMENT_RECEIVED_LABELS, DEFAULT_WRAPPER_LABELS,
  fillLabel,
  type BookingEmailLabels, type TicketEmailLabels, type DonationEmailLabels, type InvoiceEmailLabels,
  type BookingReminderEmailLabels, type PaymentReceivedEmailLabels, type EmailWrapperLabels,
} from './localize-email';
import { PLATFORM_EMAIL_MARKER } from './sender-marker';

// ─── HTML escape ──────────────────────────────────────────────────

import { esc } from './escape';
export { esc };

// ─── Branded wrapper ──────────────────────────────────────────────

interface WrapOptions {
  businessName?: string;
  logoUrl?: string;
  whitelabel?: boolean;
  wrapperLabels?: EmailWrapperLabels;
  /** A shop's email even when its name is unknown: shop look (no Waaiio logo), no support@ Reply-To. */
  shopEmail?: boolean;
}

// Brand (Owner-approved design, 2026-12-10): purple for actions, orange accent rule, WhatsApp green.
export const BRAND = { purple: '#6C2BD9', orange: '#F59E0B', green: '#25D366', ink: '#1b1724', text: '#3d3747', muted: '#7a7386', line: '#eeeaf3', page: '#f4f2f8' } as const;
/** 280×62 PNG on white (readable in dark-mode clients), shown at 140 px. */
export const EMAIL_LOGO_URL = `${appUrl}/email/waaiio-logo.png`;
export const SUPPORT_EMAIL = 'support@waaiio.com';
/** Owner-approved 2026-12-10: footer reason line on platform (Waaiio → account holder) emails only. */
export const WHY_YOU_GOT_THIS = "You get this email because you have a Waaiio account. Security emails can't be turned off.";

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
  const logo = opts?.logoUrl || '';
  const wl = opts?.whitelabel === true;
  const shop = !!biz || opts?.shopEmail === true;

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
        &copy; ${new Date().getFullYear()} Waaiio. ${esc(WL.footer)}
      </p>
      <p style="margin:4px 0 0;font-size:12px;line-height:1.5;color:${BRAND.muted}">
        ${esc(WL.tagline)}
      </p>
      ${shop ? '' : `<p style="margin:4px 0 0;font-size:12px;line-height:1.5;color:${BRAND.muted}">
        ${esc(WHY_YOU_GOT_THIS)}
      </p>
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

// Security emails (E2). Box wording and button label are from the Owner-approved mock-up (2026-12-10).
export const DIDNT_DO_THIS_TITLE = "Didn't do this?";
export const DIDNT_DO_THIS_TEXT = "Change your password now, or reply to this email and we'll help.";
export const SECURE_MY_ACCOUNT = 'Secure my account';
export const SECURE_MY_ACCOUNT_URL = `${appUrl}/forgot-password`;

/** Pale red "Didn't do this?" box with a "Secure my account" button, for security emails only. */
export function didntDoThis(url: string = SECURE_MY_ACCOUNT_URL): string {
  return `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin:20px 0 8px"><tr>
    <td style="background:#fdf1f1;border:1px solid #f6caca;border-radius:8px;padding:14px 16px;font-size:15px;line-height:1.5;color:#6b1f24">
      <strong>${DIDNT_DO_THIS_TITLE}</strong> ${esc(DIDNT_DO_THIS_TEXT)}
      <table role="presentation" cellpadding="0" cellspacing="0" style="margin-top:10px"><tr>
        <td bgcolor="#b42330" style="background:#b42330;border-radius:7px;padding:10px 16px">
          <a href="${url}" style="display:inline-block;color:#ffffff;text-decoration:none;font-size:15px;font-weight:700">${SECURE_MY_ACCOUNT}</a>
        </td>
      </tr></table>
    </td>
  </tr></table>`;
}

/** Bulletproof brand button: the whole cell is the link, at least 44px tall. */
export function btn(text: string, url: string): string {
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:24px 0"><tr>
    <td bgcolor="${BRAND.purple}" style="background:${BRAND.purple};border-radius:8px;padding:14px 28px">
      <a href="${url}" style="display:inline-block;color:#ffffff;text-decoration:none;font-size:16px;font-weight:700;line-height:1.2;border-radius:8px">${text}</a>
    </td>
  </tr></table>`;
}

export function h(text: string): string {
  return `<h2 style="margin:0 0 14px;font-size:22px;line-height:1.3;font-weight:700;color:${BRAND.ink}">${text}</h2>`;
}

export function p(text: string): string {
  return `<p style="margin:0 0 14px;font-size:16px;line-height:1.6;color:${BRAND.text}">${text}</p>`;
}

function kv(label: string, value: string): string {
  return `<tr>
    <td style="padding:8px 0;font-size:13px;color:#71717a;width:140px">${label}</td>
    <td style="padding:8px 0;font-size:13px;font-weight:600;color:#18181b">${value}</td>
  </tr>`;
}

function table(rows: string): string {
  return `<table cellpadding="0" cellspacing="0" style="width:100%;margin:16px 0;border-collapse:collapse">${rows}</table>`;
}

// ─── Sender helper ───────────────────────────────────────────────

export function businessFrom(businessName?: string): string | undefined {
  if (!businessName) return undefined;
  // Sanitize business name for email From header (remove quotes, angle brackets)
  const safe = businessName.replace(/[<>"]/g, '').trim();
  return `${safe} via Waaiio <noreply@waaiio.com>`;
}

// ─── Templates ────────────────────────────────────────────────────

export function welcomeEmail(name: string) {
  const firstName = name.split(' ')[0] || name;
  return {
    subject: `Welcome to Waaiio, ${firstName}!`,
    html: wrap(`
      ${h(`Hi ${esc(firstName)},`)}
      ${p("My name is Babajide, founder of Waaiio. Thank you for signing up — I'm genuinely excited to have you on board!")}
      ${p("I started Waaiio with a simple goal: <strong>help every business automate bookings, payments, and customer engagement on WhatsApp</strong> — without writing a single line of code. Today, we serve businesses across 16 industries in 4 countries, with Ghana coming soon, and I'm thrilled to give you the same tools.")}
      ${p("Your 14-day free trial is now active with <strong>all Pro and Premium features unlocked</strong>. Here's how to get started:")}
      <table width="100%" cellpadding="0" cellspacing="0" style="margin:16px 0">
        <tr>
          <td style="padding:12px 16px;background:#f5f0ff;border-radius:8px;border-left:4px solid #6C2BD9">
            <p style="margin:0 0 6px;font-size:14px;font-weight:600;color:#3f3f46">Step 1: Add your services or products</p>
            <p style="margin:0;font-size:13px;color:#71717a">Tell customers what you offer — the bot uses this to handle bookings and orders.</p>
          </td>
        </tr>
        <tr><td style="height:8px"></td></tr>
        <tr>
          <td style="padding:12px 16px;background:#f0fdf4;border-radius:8px;border-left:4px solid #25D366">
            <p style="margin:0 0 6px;font-size:14px;font-weight:600;color:#3f3f46">Step 2: Share your WhatsApp link</p>
            <p style="margin:0;font-size:13px;color:#71717a">Send your link to customers or post it on social media. They message, the bot handles the rest.</p>
          </td>
        </tr>
        <tr><td style="height:8px"></td></tr>
        <tr>
          <td style="padding:12px 16px;background:#fffbeb;border-radius:8px;border-left:4px solid #f59e0b">
            <p style="margin:0 0 6px;font-size:14px;font-weight:600;color:#3f3f46">Step 3: Watch bookings roll in</p>
            <p style="margin:0;font-size:13px;color:#71717a">Your bot works 24/7 — taking bookings, collecting payments, and sending confirmations while you sleep.</p>
          </td>
        </tr>
      </table>
      ${p("Need help setting up? Use <strong>Ace</strong>, our AI setup assistant — it can read your menu or price list and create your services automatically.")}
      ${btn('Go to Your Dashboard', `${appUrl}/dashboard`)}
      ${p("I genuinely care about your success. If there's anything at all I can do to help, just reply to this email — it comes straight to me.")}
      <p style="margin:24px 0 4px;font-size:14px;color:#3f3f46">Thank you, and welcome to Waaiio!</p>
      <p style="margin:0;font-size:14px;font-weight:600;color:#3f3f46">Babajide Ace</p>
      <p style="margin:2px 0 0;font-size:12px;color:#a1a1aa">Founder, Waaiio</p>
    `),
  };
}

export function businessRegisteredEmail(businessName: string, botCode: string, category: string) {
  return {
    subject: `${businessName} is live on Waaiio!`,
    html: wrap(`
      ${h('Your business is registered!')}
      ${p(`<strong>${esc(businessName)}</strong> has been set up on Waaiio. Your bot is ready to receive customers.`)}
      ${table(
        kv('Business', esc(businessName)) +
        kv('Category', esc(category.replace(/_/g, ' '))) +
        kv('Bot Code', `<code style="background:#f4f4f5;padding:2px 6px;border-radius:4px;font-family:monospace">${esc(botCode)}</code>`)
      )}
      ${btn('Set Up Your Bot', `${appUrl}/dashboard/whatsapp`)}
      ${p('Share your bot code with customers so they can start interacting with your business on WhatsApp.')}
    `),
  };
}

export function payoutApprovedEmail(businessName: string, amount: string, method: string) {
  return {
    subject: `Payout approved — ${amount}`,
    html: wrap(`
      ${h('Payout Approved')}
      ${p(`Good news! A payout for <strong>${esc(businessName)}</strong> has been approved and is being processed.`)}
      ${table(
        kv('Business', esc(businessName)) +
        kv('Amount', esc(amount)) +
        kv('Method', esc(method))
      )}
      ${p('Funds will arrive in your account within 1-3 business days depending on your bank.')}
      ${btn('View Payouts', `${appUrl}/dashboard/payouts`)}
    `),
  };
}

export function payoutPaidEmail(businessName: string, amount: string, reference: string) {
  return {
    subject: `Payout sent — ${amount}`,
    html: wrap(`
      ${h('Payout Sent!')}
      ${p(`Your payout for <strong>${esc(businessName)}</strong> has been sent to your bank account.`)}
      ${table(
        kv('Business', esc(businessName)) +
        kv('Amount', esc(amount)) +
        kv('Reference', esc(reference || '—'))
      )}
      ${p('The funds should reflect in your account shortly.')}
      ${btn('View Payouts', `${appUrl}/dashboard/payouts`)}
    `),
  };
}

/**
 * Rejected payout. Refund fix PR 6a: W11 (the money goes into the next payout
 * once fixed) is added, or N16 instead when the money is withheld (approved words).
 */
export function payoutRejectedEmail(businessName: string, amount: string, reason: string, withheld = false) {
  return {
    subject: `Payout rejected — ${amount}`,
    html: wrap(`
      ${h('Payout Rejected')}
      ${p(`A payout for <strong>${esc(businessName)}</strong> was not approved.`)}
      ${table(
        kv('Business', esc(businessName)) +
        kv('Amount', esc(amount)) +
        kv('Reason', esc(reason))
      )}
      ${p(withheld
        ? 'Not paid. Waaiio is reviewing this payout and will contact you.'
        : 'The money goes into your next payout once the problem is fixed.')}
      ${p('If you believe this is a mistake, please contact support or reply to this email.')}
      ${btn('View Payouts', `${appUrl}/dashboard/payouts`)}
    `),
  };
}

export function bankTransferAccountChangedEmail(
  businessName: string,
  change: 'added' | 'updated' | 'removed',
  accountLast4: string | null,
) {
  const verb = change === 'added' ? 'added' : change === 'updated' ? 'changed' : 'removed';
  return {
    subject: `Bank transfer account ${verb} — ${businessName}`,
    html: wrap(`
      ${h(`Bank transfer account ${verb}`)}
      ${p(`The bank account your customers pay into by direct transfer for <strong>${esc(businessName)}</strong> was ${verb}.`)}
      ${table(
        kv('Business', esc(businessName)) +
        kv('Account', accountLast4 ? `****${esc(accountLast4)}` : '—') +
        kv('Time', esc(new Date().toUTCString()))
      )}
      ${p('<strong>If this wasn\'t you</strong>, change your password now and contact Waaiio support. Customers may be sending money to this account.')}
      ${btn('Review Payment Settings', `${appUrl}/dashboard/settings`)}
    `),
  };
}

/**
 * Payout account changed (E2): the subjects and first sentences are unchanged; the old line
 * "If this wasn't you, contact support…" becomes the approved "Didn't do this?" box, and the
 * email gets a "Review payout settings" button.
 */
export function payoutAccountNoticeEmail(kind: 'updated' | 'disconnected' | 'stripe_connected' | 'square_connected', businessName: string) {
  const biz = `<strong>${esc(businessName)}</strong>`;
  const subject = {
    updated: `Payout account updated — ${businessName}`,
    disconnected: `Payout account disconnected — ${businessName}`,
    stripe_connected: `Stripe payout account connected — ${businessName}`,
    square_connected: `Square payout account connected — ${businessName}`,
  }[kind];
  const body = {
    updated: p(`The payout account for ${biz} has been updated.`),
    disconnected: p(`The payout account for ${biz} has been disconnected.`) + p('Payments will be held until a new account is connected.'),
    stripe_connected: p(`A Stripe payout account has been connected to ${biz}.`),
    square_connected: p(`A Square payout account has been connected to ${biz}.`),
  }[kind];
  return { subject, html: wrap(body + btn(REVIEW_PAYOUT_SETTINGS, `${appUrl}/dashboard/payouts`) + didntDoThis()) };
}
/** New button label (E2), listed for the Owner's wording pass. */
export const REVIEW_PAYOUT_SETTINGS = 'Review payout settings';

export function newDeviceSignInEmail(details: {
  name: string;
  time: string;
  ip: string;
  device: string;
  location: string;
  resetUrl: string;
}) {
  return {
    subject: 'New sign-in to your Waaiio account',
    html: wrap(`
      ${h('New sign-in to your Waaiio account')}
      ${p(`Hi ${esc(details.name)}, your Waaiio account was just signed in to from a device we haven't seen before.`)}
      ${table(
        kv('Time', esc(details.time)) +
        kv('Device', esc(details.device)) +
        kv('Location', esc(details.location)) +
        kv('IP address', esc(details.ip))
      )}
      ${p('If this was you, no action is needed.')}
      ${p('<strong>If this wasn\'t you</strong>, change your password now.')}
      ${btn('Change Password Now', details.resetUrl)}
    `),
  };
}

export function kycRequestedEmail(businessName: string, level: string, documentsNeeded: string[]) {
  const docList = documentsNeeded.map(d => `<li>${esc(d)}</li>`).join('');
  return {
    subject: `Verification required for ${businessName}`,
    html: wrap(`
      ${h('Verification Required')}
      ${p(`To unlock higher payout limits for <strong>${esc(businessName)}</strong>, we need you to verify your business.`)}
      ${table(kv('Requested Level', esc(level)))}
      ${p('<strong>Documents needed:</strong>')}
      <ul style="margin:0 0 12px;padding-left:20px;font-size:14px;line-height:1.8;color:#3f3f46">
        ${docList}
      </ul>
      ${btn('Upload Documents', `${appUrl}/dashboard/verification`)}
      ${p('Verification typically takes 1-2 business days after submission.')}
    `),
  };
}

export function kycApprovedEmail(businessName: string, level: string, newLimit: string) {
  return {
    subject: `Verification approved — ${businessName}`,
    html: wrap(`
      ${h('Verification Approved!')}
      ${p(`<strong>${esc(businessName)}</strong> has been verified at the <strong>${esc(level)}</strong> level.`)}
      ${table(
        kv('Level', esc(level)) +
        kv('Monthly Payout Limit', esc(newLimit))
      )}
      ${p('You can now receive payouts up to your new limit.')}
      ${btn('View Dashboard', `${appUrl}/dashboard`)}
    `),
  };
}

export function kycRejectedEmail(businessName: string, reason: string) {
  return {
    subject: `Verification update — ${businessName}`,
    html: wrap(`
      ${h('Verification Not Approved')}
      ${p(`We were unable to verify <strong>${esc(businessName)}</strong> at this time.`)}
      ${table(kv('Reason', esc(reason)))}
      ${p('Please review the feedback, update your documents, and resubmit.')}
      ${btn('Resubmit Documents', `${appUrl}/dashboard/verification`)}
    `),
  };
}

export function bookingConfirmationEmail(details: {
  firstName: string;
  businessName: string;
  businessLogoUrl?: string;
  date: string;
  time: string;
  quantity: number;
  referenceCode: string;
  amount: number;
  formattedAmount?: string;
  quantityLabel: string;
  confirmationEmoji: string;
  googleCalendarUrl?: string;
  whitelabel?: boolean;
  /** Slice 5B: pre-translated Waaiio-owned labels (optional — English defaults used when absent) */
  labels?: BookingEmailLabels;
  wrapperLabels?: EmailWrapperLabels;
}) {
  const { firstName, businessName, businessLogoUrl, date, time, quantity, referenceCode, amount, formattedAmount, quantityLabel, confirmationEmoji, googleCalendarUrl, whitelabel } = details;
  const L = details.labels || DEFAULT_BOOKING_LABELS;
  const amountDisplay = formattedAmount || (amount > 0 ? amount.toLocaleString() : '');
  const vals = { business: businessName, name: firstName, emoji: confirmationEmoji };
  const calendarBtn = googleCalendarUrl
    ? `<table cellpadding="0" cellspacing="0" style="margin:16px 0"><tr>
        <td style="background:#4285f4;border-radius:8px;padding:10px 20px">
          <a href="${googleCalendarUrl}" style="color:#ffffff;text-decoration:none;font-size:13px;font-weight:600">📅 ${esc(L.calendarBtn)}</a>
        </td>
      </tr></table>`
    : '';
  return {
    subject: fillLabel(L.subject, vals),
    from: businessFrom(businessName),
    html: wrap(`
      ${h(esc(fillLabel(L.heading, vals)))}
      ${p(esc(fillLabel(L.greeting, vals)))}
      ${table(
        kv(esc(L.lblReference), `<code style="background:#f4f4f5;padding:2px 6px;border-radius:4px;font-family:monospace">${esc(referenceCode)}</code>`) +
        kv(esc(L.lblDate), esc(date)) +
        kv(esc(L.lblTime), esc(time)) +
        kv(esc(quantityLabel), String(quantity)) +
        (amount > 0 ? kv(esc(L.lblAmount), esc(amountDisplay)) : '')
      )}
      ${calendarBtn}
      ${p(esc(L.reminderNote))}
    `, { businessName, logoUrl: businessLogoUrl, whitelabel, wrapperLabels: details.wrapperLabels }),
  };
}

export function bookingReminderEmail(
  businessName: string,
  guestName: string,
  serviceName: string,
  date: string,
  time: string,
  referenceCode: string,
  businessLogoUrl?: string,
  whitelabel?: boolean,
  labels?: BookingReminderEmailLabels,
  wrapperLabels?: EmailWrapperLabels,
) {
  const L = labels || DEFAULT_REMINDER_LABELS;
  const vals = { name: guestName, business: businessName, service: serviceName };
  return {
    subject: fillLabel(L.subject, vals),
    from: businessFrom(businessName),
    html: wrap(`
      ${h(esc(L.heading))}
      ${p(esc(fillLabel(L.greeting, vals)))}
      ${table(
        kv(esc(L.lblService), esc(serviceName)) +
        kv(esc(L.lblDate), esc(date)) +
        (time ? kv(esc(L.lblTime), esc(time)) : '') +
        kv(esc(L.lblReference), `<code style="background:#f4f4f5;padding:2px 6px;border-radius:4px;font-family:monospace">${esc(referenceCode)}</code>`)
      )}
      ${p(esc(L.seeYou))}
    `, { businessName, logoUrl: businessLogoUrl, whitelabel, wrapperLabels }),
  };
}

export function paymentReceivedEmail(businessName: string, amount: string, service: string) {
  return {
    subject: `Payment received — ${amount}`,
    html: wrap(`
      ${h('Payment Received')}
      ${p(`<strong>${esc(businessName)}</strong> received a new payment.`)}
      ${table(
        kv('Service', esc(service)) +
        kv('Amount', esc(amount))
      )}
      ${btn('View Payments', `${appUrl}/dashboard/payments`)}
    `),
  };
}

export function subscriptionActivatedEmail(businessName: string, tier: string, trialEnds: string) {
  return {
    subject: `Subscription activated — ${tier} plan`,
    html: wrap(`
      ${h('Subscription Activated')}
      ${p(`<strong>${esc(businessName)}</strong> is now on the <strong>${esc(tier)}</strong> plan.`)}
      ${table(
        kv('Plan', esc(tier)) +
        kv('Trial Ends', esc(trialEnds))
      )}
      ${p('Enjoy all the features of your new plan!')}
      ${btn('View Dashboard', `${appUrl}/dashboard`)}
    `),
  };
}

export function newOrderEmail(details: {
  businessName: string;
  referenceCode: string;
  customerName: string;
  items: Array<{ name: string; quantity: number; price: number; variant_label?: string }>;
  totalAmount: string;
  deliveryAddress?: string;
  dashboardUrl: string;
}) {
  const { businessName, referenceCode, customerName, items, totalAmount, deliveryAddress, dashboardUrl } = details;
  const itemRows = items.map(i => {
    const label = i.variant_label ? `${esc(i.name)} (${esc(i.variant_label)})` : esc(i.name);
    return `<tr>
      <td style="padding:6px 0;font-size:13px;color:#3f3f46">${label}</td>
      <td style="padding:6px 0;font-size:13px;color:#3f3f46;text-align:center">x${i.quantity}</td>
    </tr>`;
  }).join('');

  return {
    subject: `New order received — ${referenceCode}`,
    html: wrap(`
      ${h('New Order Received!')}
      ${p(`<strong>${esc(businessName)}</strong> just received a new order.`)}
      ${table(
        kv('Reference', `<code style="background:#f4f4f5;padding:2px 6px;border-radius:4px;font-family:monospace">${esc(referenceCode)}</code>`) +
        kv('Customer', esc(customerName)) +
        kv('Total', `<strong>${esc(totalAmount)}</strong>`) +
        (deliveryAddress ? kv('Delivery', esc(deliveryAddress)) : '')
      )}
      ${p('<strong>Items:</strong>')}
      <table cellpadding="0" cellspacing="0" style="width:100%;margin:0 0 16px">${itemRows}</table>
      ${btn('View Order', dashboardUrl)}
      ${p('Log in to your dashboard to manage this order.')}
    `),
  };
}

export function newBookingOwnerEmail(details: {
  businessName: string;
  referenceCode: string;
  customerName: string;
  date: string;
  time: string;
  quantity: number;
  quantityLabel: string;
  amount?: string;
  preBookingAnswers?: Array<{ label: string; answer: string }>;
  dashboardUrl: string;
}) {
  const { businessName, referenceCode, customerName, date, time, quantity, quantityLabel, amount, dashboardUrl } = details;
  const answers = details.preBookingAnswers || [];
  return {
    subject: `New booking — ${referenceCode}`,
    html: wrap(`
      ${h('New Booking!')}
      ${p(`<strong>${esc(businessName)}</strong> just received a new booking.`)}
      ${table(
        kv('Reference', `<code style="background:#f4f4f5;padding:2px 6px;border-radius:4px;font-family:monospace">${esc(referenceCode)}</code>`) +
        kv('Customer', esc(customerName)) +
        kv('Date', esc(date)) +
        kv('Time', esc(time)) +
        kv(esc(quantityLabel), String(quantity)) +
        (amount ? kv('Amount', esc(amount)) : '') +
        answers.map(a => kv(esc(a.label), esc(a.answer))).join('')
      )}
      ${btn('View Bookings', dashboardUrl)}
      ${p('Log in to your dashboard to manage this booking.')}
    `),
  };
}

export function trialExpiringEmail(businessName: string, daysLeft: number) {
  return {
    subject: `Your free trial ends in ${daysLeft} day${daysLeft === 1 ? '' : 's'}`,
    html: wrap(`
      ${h('Your Trial Is Ending Soon')}
      ${p(`The free trial for <strong>${esc(businessName)}</strong> ends in <strong>${daysLeft} day${daysLeft === 1 ? '' : 's'}</strong>.`)}
      ${p('After the trial, Pro and Premium features switch off unless you upgrade. Upgrade to keep the features you use and lower your per-transaction fee.')}
      ${table(
        kv('Free Plan', '3% per transaction') +
        kv('Pro Plan', '1.5% per transaction — lower fees, more features') +
        kv('Premium Plan', '1% per transaction — all features')
      )}
      ${btn('Upgrade Now', `${appUrl}/dashboard/settings`)}
      ${p('Your bot will continue working on the Free plan — nothing breaks, and your per-transaction fee stays the same.')}
    `),
  };
}

export function trialEndedEmail(businessName: string) {
  return {
    subject: `Your free trial has ended — ${businessName}`,
    html: wrap(`
      ${h('Free Trial Ended')}
      ${p(`The free trial for <strong>${esc(businessName)}</strong> has ended.`)}
      ${p('Your bot is still active on the <strong>Free plan</strong>. Pro and Premium features are now switched off. Your per-transaction fee stays the same.')}
      ${p('Upgrade to reduce your fees and unlock premium features like loyalty programs, broadcasts, e-signatures, and more.')}
      ${btn('Upgrade Plan', `${appUrl}/dashboard/settings`)}
    `),
  };
}

export function subscriptionRenewalReceiptEmail(businessName: string, plan: string, amount: string, currency: string, nextDate: string) {
  return {
    subject: `Subscription renewed — ${businessName}`,
    html: wrap(`
      ${h('Subscription Renewed')}
      ${p(`Your <strong>${esc(plan)}</strong> subscription for <strong>${esc(businessName)}</strong> has been renewed.`)}
      ${table(
        kv('Business', esc(businessName)) +
        kv('Plan', esc(plan)) +
        kv('Amount', `${esc(currency)} ${esc(amount)}`) +
        kv('Next Renewal', esc(nextDate))
      )}
      ${p('Thank you for being a Waaiio customer. Your premium features remain active.')}
      ${btn('View Dashboard', 'https://www.waaiio.com/dashboard')}
    `),
  };
}

export function subscriptionExpiringEmail(businessName: string, daysLeft: number, renewUrl: string) {
  const urgency = daysLeft === 1 ? 'tomorrow' : `in ${daysLeft} days`;
  const urgencyTitle = daysLeft === 1 ? 'Your Subscription Expires Tomorrow' : 'Your Subscription Is Expiring Soon';
  return {
    subject: `Your subscription expires ${urgency} — ${businessName}`,
    html: wrap(`
      ${h(urgencyTitle)}
      ${p(`The paid subscription for <strong>${esc(businessName)}</strong> expires <strong>${urgency}</strong>.`)}
      ${p('After expiry, your business will be moved to the <strong>Free plan</strong>. You will lose access to premium features and your per-transaction fee will increase.')}
      ${table(
        kv('Business', esc(businessName)) +
        kv('Expires', urgency) +
        kv('After Expiry', 'Free plan (3% per transaction)')
      )}
      ${btn('Renew Subscription', renewUrl)}
      ${p('Renew now to keep your current plan and avoid any interruption to your premium features.')}
    `),
  };
}

export function subscriptionExpiredEmail(businessName: string, renewUrl: string) {
  return {
    subject: `Your subscription has expired — ${businessName}`,
    html: wrap(`
      ${h('Subscription Expired')}
      ${p(`The paid subscription for <strong>${esc(businessName)}</strong> has expired.`)}
      ${p('Your business has been moved to the <strong>Free plan</strong>. A 3% per-transaction fee now applies, and premium features have been disabled.')}
      ${table(
        kv('Business', esc(businessName)) +
        kv('Current Plan', 'Free') +
        kv('Transaction Fee', '3%')
      )}
      ${p('Your bot is still active and will continue to serve customers. Upgrade anytime to restore your previous plan and lower fees.')}
      ${btn('Renew Subscription', renewUrl)}
    `),
  };
}

/**
 * #597: Transfer webhook notification — status confirmed.
 * Does NOT claim monetary amounts or bank receipt (currency/settlement unverified).
 * Used by transfer webhook handlers until PR-A2 establishes currency provenance.
 */
export function payoutTransferStatusEmail(businessName: string, reference: string) {
  return {
    subject: `Payout update — ${esc(businessName)}`,
    html: wrap(`
      ${h('Payout Status Updated')}
      ${p(`A payout for <strong>${esc(businessName)}</strong> has been processed by the payment provider.`)}
      ${table(kv('Reference', esc(reference || '—')))}
      ${p('Check your dashboard for full details.')}
      ${btn('View Payouts', `${appUrl}/dashboard/payouts`)}
    `),
  };
}

/**
 * #597: Transfer webhook notification — failure/reversal.
 * Does NOT claim monetary amounts, bank receipt or automatic retry.
 * Refund fix PR 6a: W12 (approved words) says where the money goes.
 */
export function payoutTransferFailureEmail(businessName: string, reference: string, reason: string) {
  return {
    subject: `Payout issue — ${esc(businessName)}`,
    html: wrap(`
      ${h('Payout Issue')}
      ${p(`A payout for <strong>${esc(businessName)}</strong> encountered an issue.`)}
      ${table(
        kv('Reference', esc(reference || '—')) +
        kv('Status', esc(reason))
      )}
      ${p('Please check your bank details. The money goes into your next payout once this is fixed.')}
      ${p('Check your dashboard for details or contact support.')}
      ${btn('View Payouts', `${appUrl}/dashboard/payouts`)}
    `),
  };
}

export function paymentFailedEmail(businessName: string, amount: string, reason: string) {
  return {
    subject: `Payment failed — ${businessName}`,
    html: wrap(`
      ${h('Payment Failed')}
      ${p(`A payment attempt for <strong>${esc(businessName)}</strong> was unsuccessful.`)}
      ${table(
        kv('Amount', esc(amount)) +
        kv('Reason', esc(reason || 'Payment was declined'))
      )}
      ${p('The customer may need to retry with a different payment method. No action is required from you — the customer has been notified.')}
      ${btn('View Dashboard', `${appUrl}/dashboard`)}
    `),
  };
}

export function weeklyDigestEmail(businessName: string, stats: {
  bookings: number;
  revenue: string;
  newCustomers: number;
  topService: string;
}) {
  return {
    subject: `Weekly summary — ${businessName}`,
    html: wrap(`
      ${h('Weekly Summary')}
      ${p(`Here's how <strong>${esc(businessName)}</strong> did this week:`)}
      ${table(
        kv('Bookings', String(stats.bookings)) +
        kv('Revenue', esc(stats.revenue)) +
        kv('New Customers', String(stats.newCustomers)) +
        kv('Top Service', esc(stats.topService))
      )}
      ${btn('View Full Analytics', `${appUrl}/dashboard/analytics`)}
      ${p('Keep up the great work!')}
    `),
  };
}

export function invoiceEmail(details: {
  businessName: string;
  businessLogoUrl?: string;
  referenceCode: string;
  totalAmount: string;
  dueDate: string;
  customerName: string;
  items: Array<{ description: string; quantity: number; unitPrice: number; amount: number }>;
  invoiceUrl: string;
  currency: string;
  whitelabel?: boolean;
  /** Slice 5B: pre-translated labels */
  labels?: InvoiceEmailLabels;
  wrapperLabels?: EmailWrapperLabels;
}) {
  const { businessName, businessLogoUrl, referenceCode, totalAmount, dueDate, customerName, items, invoiceUrl } = details;
  const L = details.labels || DEFAULT_INVOICE_LABELS;
  const vals = { ref: referenceCode, business: businessName, name: customerName };

  const itemRows = items.map(i =>
    `<tr>
      <td style="padding:6px 0;font-size:13px;color:#3f3f46;border-bottom:1px solid #f4f4f5">${esc(i.description)}</td>
      <td style="padding:6px 0;font-size:13px;color:#3f3f46;text-align:center;border-bottom:1px solid #f4f4f5">x${i.quantity}</td>
      <td style="padding:6px 0;font-size:13px;color:#3f3f46;text-align:right;border-bottom:1px solid #f4f4f5">${i.amount.toLocaleString()}</td>
    </tr>`
  ).join('');

  return {
    subject: fillLabel(L.subject, vals),
    from: businessFrom(businessName),
    html: wrap(`
      ${h(esc(fillLabel(L.heading, vals)))}
      ${p(esc(fillLabel(L.greeting, vals)))}
      ${table(
        kv(esc(L.lblReference), `<code style="background:#f4f4f5;padding:2px 6px;border-radius:4px;font-family:monospace">${esc(referenceCode)}</code>`) +
        kv(esc(L.lblAmount), `<strong>${esc(totalAmount)}</strong>`) +
        kv(esc(L.lblDueDate), esc(dueDate))
      )}
      ${items.length > 0 ? `
        ${p(`<strong>${esc(L.lblItems)}</strong>`)}
        <table cellpadding="0" cellspacing="0" style="width:100%;margin:0 0 16px">
          <tr>
            <td style="padding:6px 0;font-size:11px;font-weight:600;color:#71717a;border-bottom:1px solid #e4e4e7">${esc(L.colItem)}</td>
            <td style="padding:6px 0;font-size:11px;font-weight:600;color:#71717a;text-align:center;border-bottom:1px solid #e4e4e7">${esc(L.colQty)}</td>
            <td style="padding:6px 0;font-size:11px;font-weight:600;color:#71717a;text-align:right;border-bottom:1px solid #e4e4e7">${esc(L.colAmount)}</td>
          </tr>
          ${itemRows}
        </table>
      ` : ''}
      ${btn(esc(L.viewPay), invoiceUrl)}
      ${p(esc(L.copyLink))}
      ${p(`<a href="${invoiceUrl}" style="color:#6C2BD9;word-break:break-all">${invoiceUrl}</a>`)}
    `, { businessName, logoUrl: businessLogoUrl, whitelabel: details.whitelabel, wrapperLabels: details.wrapperLabels }),
  };
}

export function ticketConfirmationEmail(details: {
  firstName: string;
  businessName: string;
  businessLogoUrl?: string;
  eventName: string;
  eventDate: string;
  eventTime?: string;
  venue: string;
  quantity: number;
  referenceCode: string;
  formattedAmount: string;
  ticketCodes: string[];
  whitelabel?: boolean;
  /** Slice 5B: pre-translated labels */
  labels?: TicketEmailLabels;
  wrapperLabels?: EmailWrapperLabels;
}) {
  const { firstName, businessName, businessLogoUrl, eventName, eventDate, eventTime, venue, quantity, referenceCode, formattedAmount, ticketCodes } = details;
  const L = details.labels || DEFAULT_TICKET_LABELS;
  // Singular/plural comes from the label, not English grammar
  const vals = { name: firstName, count: String(quantity), event: eventName };
  const ticketList = ticketCodes.map((code, i) => kv(esc(`${L.lblTicketN} ${i + 1}`), `<code style="background:#f4f4f5;padding:2px 6px;border-radius:4px;font-family:monospace">${esc(code)}</code>`)).join('');

  return {
    subject: fillLabel(L.subject, vals),
    from: businessFrom(businessName),
    html: wrap(`
      ${h(esc(L.heading))}
      ${p(esc(fillLabel(L.greeting, vals)))}
      ${table(
        kv(esc(L.lblEvent), `<strong>${esc(eventName)}</strong>`) +
        kv(esc(L.lblOrganizer), esc(businessName)) +
        kv(esc(L.lblDate), esc(eventDate)) +
        (eventTime ? kv(esc(L.lblTime), esc(eventTime)) : '') +
        (venue ? kv(esc(L.lblVenue), esc(venue)) : '') +
        kv(esc(L.lblTickets), String(quantity)) +
        kv(esc(L.lblAmount), esc(formattedAmount)) +
        kv(esc(L.lblReference), `<code style="background:#f4f4f5;padding:2px 6px;border-radius:4px;font-family:monospace">${esc(referenceCode)}</code>`)
      )}
      ${ticketList ? `${p(`<strong>${esc(L.lblTicketCodes)}</strong>`)}${table(ticketList)}` : ''}
      ${p(esc(L.showQr))}
      ${p(esc(L.enjoyEvent))}
    `, { businessName, logoUrl: businessLogoUrl, whitelabel: details.whitelabel, wrapperLabels: details.wrapperLabels }),
  };
}

export function donationReceiptEmail(details: {
  donorName: string;
  businessName: string;
  campaignTitle: string;
  formattedAmount: string;
  referenceCode: string;
  whitelabel?: boolean;
  /** Slice 5B: pre-translated labels */
  labels?: DonationEmailLabels;
  wrapperLabels?: EmailWrapperLabels;
}) {
  const { donorName, businessName, campaignTitle, formattedAmount, referenceCode } = details;
  const L = details.labels || DEFAULT_DONATION_LABELS;
  const firstName = donorName.split(' ')[0] || 'there';
  const vals = { name: firstName, campaign: campaignTitle, amount: formattedAmount };

  return {
    subject: fillLabel(L.subject, vals),
    from: businessFrom(businessName),
    html: wrap(`
      ${h(esc(L.heading))}
      ${p(esc(fillLabel(L.greeting, vals)))}
      ${table(
        kv(esc(L.lblCampaign), `<strong>${esc(campaignTitle)}</strong>`) +
        kv(esc(L.lblOrganizer), esc(businessName)) +
        kv(esc(L.lblAmount), esc(formattedAmount)) +
        kv(esc(L.lblReference), `<code style="background:#f4f4f5;padding:2px 6px;border-radius:4px;font-family:monospace">${esc(referenceCode)}</code>`)
      )}
      ${p(esc(L.support))}
    `, { businessName, whitelabel: details.whitelabel, wrapperLabels: details.wrapperLabels }),
  };
}

export function accountDeletionConfirmationEmail(name: string, deletionDate: string, isGracePeriod: boolean) {
  const subject = isGracePeriod
    ? 'Your Waaiio account is scheduled for deletion'
    : 'Your Waaiio account has been deleted';

  const body = isGracePeriod
    ? `
      ${h('Account Deletion Scheduled')}
      ${p(`Hi ${esc(name)}, your Waaiio account has been scheduled for deletion.`)}
      ${table(
        kv('Deletion Date', esc(deletionDate)) +
        kv('Grace Period', '30 days')
      )}
      ${p('If you change your mind, simply log back in before the deletion date and your account will be restored.')}
      ${p('After the deletion date, all your data will be permanently removed and cannot be recovered.')}
      ${btn('Cancel Deletion', `${appUrl}/login`)}
    `
    : `
      ${h('Account Deleted')}
      ${p(`Hi ${esc(name)}, your Waaiio account and all associated data have been permanently deleted.`)}
      ${p('This includes your business profiles, bookings, orders, payments, and customer data.')}
      ${p('If you believe this was done in error, please contact us immediately at support@waaiio.com.')}
      ${p('We\'re sorry to see you go. You can always create a new account at any time.')}
      ${btn('Visit Waaiio', appUrl)}
    `;

  return { subject, html: wrap(body) };
}

/**
 * Data Breach Notification Email
 * GDPR Article 34 — Communication of a personal data breach to the data subject
 * Must be sent within 72 hours of discovering a breach.
 */
export function dataBreachNotificationEmail(
  userName: string,
  breachDate: string,
  dataAffected: string[],
  actionsTaken: string[],
) {
  const affectedList = dataAffected.map(d => `<li>${esc(d)}</li>`).join('');
  const actionsList = actionsTaken.map(a => `<li>${esc(a)}</li>`).join('');

  return {
    subject: 'Important Security Notice — Waaiio',
    html: wrap(`
      ${h('Security Notice')}
      ${p(`Dear ${esc(userName)},`)}
      ${p('We are writing to inform you of a data security incident that may have affected your personal information.')}
      ${table(
        kv('Date Discovered', esc(breachDate)) +
        kv('Status', 'Under investigation')
      )}
      ${p('<strong>What information was affected:</strong>')}
      <ul style="margin:0 0 12px;padding-left:20px;font-size:14px;line-height:1.8;color:#3f3f46">
        ${affectedList}
      </ul>
      ${p('<strong>What we have done:</strong>')}
      <ul style="margin:0 0 12px;padding-left:20px;font-size:14px;line-height:1.8;color:#3f3f46">
        ${actionsList}
      </ul>
      ${p('<strong>What you should do:</strong>')}
      <ul style="margin:0 0 12px;padding-left:20px;font-size:14px;line-height:1.8;color:#3f3f46">
        <li>Change your Waaiio password immediately</li>
        <li>If you used the same password elsewhere, change those too</li>
        <li>Monitor your accounts for suspicious activity</li>
        <li>Enable two-factor authentication if not already active</li>
      </ul>
      ${btn('Change Password', `${appUrl}/forgot-password`)}
      ${p('We take the security of your data extremely seriously and sincerely apologize for any inconvenience this may cause.')}
      ${p('If you have any questions or concerns, please contact our Data Protection Officer at <a href="mailto:dpo@waaiio.com" style="color:#6C2BD9">dpo@waaiio.com</a>.')}
    `),
  };
}

// ─── Generic notification (for proactive messages that need email fallback) ──

/**
 * Generic business notification email — used as email fallback/dual-delivery
 * when sending proactive WhatsApp messages (reminders, confirmations, alerts).
 */
export function businessNotificationEmail(opts: {
  businessName: string;
  title: string;
  message: string;
  details?: Record<string, string>;
  ctaLabel?: string;
  ctaUrl?: string;
  businessLogoUrl?: string;
  whitelabel?: boolean;
}) {
  const detailRows = opts.details
    ? Object.entries(opts.details).map(([k, v]) => kv(k, esc(v))).join('')
    : '';

  return {
    subject: `${opts.title} — ${opts.businessName}`,
    html: wrap(`
      ${h(esc(opts.title))}
      ${p(esc(opts.message))}
      ${detailRows ? table(detailRows) : ''}
      ${opts.ctaLabel && opts.ctaUrl ? btn(opts.ctaLabel, opts.ctaUrl) : ''}
    `, { businessName: opts.businessName, logoUrl: opts.businessLogoUrl, whitelabel: opts.whitelabel }),
  };
}
