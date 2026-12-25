/**
 * The WhatsApp-only storefront landing (#1557). Shown when a reachable merchant has turned their
 * web storefront OFF (businesses.metadata.web_shop_enabled === false): the product shop /s/, the
 * service-booking page /b/ and the reservation page /property/ all render this instead of their
 * Not-Found state, so the link still opens and points the customer to WhatsApp (Owner 2026-12-24).
 *
 * Server component, self-contained (no 'use client', no route-folder imports). Visual language
 * matches the Owner-approved web shop pages: white page, hairline borders, no shadows or gradients,
 * WhatsApp-green pill button, phone first. Only shown for a business already confirmed reachable, so
 * the name/logo here never leak for a suspended, inactive or missing business.
 */

function WhatsAppIcon({ className = 'h-5 w-5' }: { className?: string }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" className={className} fill="currentColor">
      <path d="M17.47 14.38c-.3-.15-1.76-.87-2.03-.97-.27-.1-.47-.15-.67.15-.2.3-.77.96-.94 1.16-.17.2-.35.22-.64.07-.3-.15-1.26-.46-2.39-1.48-.88-.79-1.48-1.76-1.65-2.06-.17-.3-.02-.46.13-.6.13-.14.3-.35.45-.52.15-.17.2-.3.3-.5.1-.2.05-.37-.02-.52-.08-.15-.67-1.62-.92-2.22-.24-.58-.49-.5-.67-.51h-.57c-.2 0-.52.07-.79.37-.27.3-1.04 1.02-1.04 2.48 0 1.46 1.07 2.88 1.21 3.07.15.2 2.1 3.2 5.08 4.49.71.31 1.26.49 1.69.62.71.23 1.36.2 1.87.12.57-.08 1.76-.72 2.01-1.42.25-.7.25-1.29.17-1.42-.07-.13-.27-.2-.57-.35zM12.05 21.5h-.01a9.4 9.4 0 01-4.8-1.31l-.34-.2-3.57.93.95-3.48-.22-.36a9.4 9.4 0 01-1.44-5.02c0-5.2 4.23-9.43 9.44-9.43 2.52 0 4.89.98 6.67 2.77a9.37 9.37 0 012.76 6.67c0 5.2-4.23 9.43-9.44 9.43zm8.03-17.46A11.3 11.3 0 0012.05.72C5.79.72.7 5.8.7 12.06c0 2 .52 3.95 1.52 5.67L.6 23.65l6.05-1.59a11.3 11.3 0 005.4 1.38h.01c6.25 0 11.34-5.09 11.35-11.35 0-3.03-1.18-5.88-3.33-8.02z" />
    </svg>
  );
}

function Logo({ name, url }: { name: string; url: string | null }) {
  const box = 'h-20 w-20 text-2xl';
  if (url) return <img src={url} alt={name} className={`${box} rounded-full border border-gray-200 object-cover dark:border-gray-800`} />;
  const initials = name.split(/\s+/).filter(Boolean).slice(0, 2).map(w => w.charAt(0).toUpperCase()).join('');
  return (
    <div aria-hidden="true" className={`${box} flex items-center justify-center rounded-full border border-gray-200 bg-gray-50 font-medium text-gray-700 dark:border-gray-800 dark:bg-gray-900 dark:text-gray-200`}>
      {initials || '•'}
    </div>
  );
}

export interface WhatsappOnlyNoticeProps {
  businessName: string;
  logoUrl: string | null;
  /** Per-surface message, e.g. "This shop is currently accepting orders on WhatsApp only." */
  message: string;
  /** Button label, e.g. "Order on WhatsApp" or "Book on WhatsApp". */
  buttonLabel: string;
  /** The canonical short merchant link, www.waaiio.com/m/<BOTCODE> (never wa.me). */
  whatsappUrl: string;
}

export function WhatsappOnlyNotice({ businessName, logoUrl, message, buttonLabel, whatsappUrl }: WhatsappOnlyNoticeProps) {
  return (
    <div className="flex min-h-screen items-center justify-center bg-white px-4 font-normal text-gray-900 dark:bg-gray-950 dark:text-gray-100">
      <div className="flex max-w-sm flex-col items-center text-center">
        <Logo name={businessName} url={logoUrl} />
        <h1 className="mt-5 text-xl font-medium text-gray-900 dark:text-gray-100">{businessName}</h1>
        <p className="mt-3 text-gray-600 dark:text-gray-300">{message}</p>
        <a
          href={whatsappUrl}
          className="mt-6 inline-flex min-h-[48px] items-center justify-center gap-2 rounded-full bg-[#25D366] px-6 py-3 text-base font-medium text-gray-950 hover:bg-[#20bd5a] focus:outline-none focus-visible:ring-2 focus-visible:ring-gray-900 focus-visible:ring-offset-2 dark:focus-visible:ring-white dark:focus-visible:ring-offset-gray-950"
        >
          <WhatsAppIcon />
          {buttonLabel}
        </a>
      </div>
    </div>
  );
}
