/**
 * Put in the <head> of shop-branded and white-label emails by wrap() (lib/email/templates.ts).
 * sendEmail (lib/email/client.ts) reads it: a shop's email gets no Waaiio Reply-To.
 * Own module so tests that mock the email client still get the real value in templates.
 */
export const SHOP_EMAIL_MARKER = '<meta name="x-sender-kind" content="shop">';
