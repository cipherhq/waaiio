import type { Metadata } from 'next';
import { OFFICIAL_WHATSAPP_NUMBERS, WAAIIO_TEAM_WHATSAPP_LINES } from '@/lib/official-whatsapp-numbers';

export const metadata: Metadata = {
  alternates: { canonical: '/official-numbers' },
  title: { absolute: 'Our official WhatsApp numbers | Waaiio' },
  description:
    'The only WhatsApp numbers Waaiio messages you from. Check a number here before you reply to anyone claiming to be Waaiio.',
};

export default function OfficialNumbersPage() {
  return (
    <div className="mx-auto max-w-2xl px-4 py-24 sm:py-32">
      <h1 className="text-3xl font-bold tracking-tight text-gray-900 sm:text-4xl">
        Our official WhatsApp numbers
      </h1>
      <p className="mt-4 text-lg text-gray-600">
        Waaiio only messages you from the numbers below. Shops on Waaiio can also use their own
        WhatsApp number &mdash; you&apos;ll reach them through a waaiio.com link.
      </p>

      <ul className="mt-8 divide-y divide-gray-200 rounded-xl border border-gray-200 bg-white">
        {OFFICIAL_WHATSAPP_NUMBERS.map((n) => (
          <li key={n.display} className="flex items-center gap-4 px-5 py-4">
            <span aria-hidden="true" className="text-2xl">{n.flag}</span>
            <span className="flex-1 font-medium text-gray-900">
              {n.country}
              {'role' in n && <span className="block text-xs font-normal text-gray-500">{n.role}</span>}
            </span>
            <span className="font-semibold tabular-nums text-gray-900">{n.display}</span>
          </li>
        ))}
      </ul>

      <h2 className="mt-10 text-xl font-semibold text-gray-900">Waaiio team (support chat)</h2>
      <ul className="mt-4 divide-y divide-gray-200 rounded-xl border border-gray-200 bg-white">
        {WAAIIO_TEAM_WHATSAPP_LINES.map((n) => (
          <li key={n.country} className="flex items-center gap-4 px-5 py-4">
            <span aria-hidden="true" className="text-2xl">{n.flag}</span>
            <span className="flex-1 font-medium text-gray-900">{n.country}</span>
            <span className="font-semibold tabular-nums text-gray-900">{n.display}</span>
          </li>
        ))}
      </ul>

      <p className="mt-8 text-gray-700">
        If someone contacts you from another number claiming to be Waaiio, don&apos;t share codes
        or payment details. Email{' '}
        <a href="mailto:support@waaiio.com" className="font-medium text-brand underline">
          support@waaiio.com
        </a>
        .
      </p>
    </div>
  );
}
