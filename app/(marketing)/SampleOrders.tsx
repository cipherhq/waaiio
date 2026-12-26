import Image from 'next/image';

/**
 * A picture of the Orders page in the dashboard (app/dashboard/orders/page.tsx) with a made-up kitchen's orders.
 * Built from the same classes instead of a screenshot, so it stays sharp and fits a phone. Nothing in it can be used.
 */

const DAY = 86_400_000;
/** The shop is in Lagos, so its days are Lagos days. */
const day = (at: number) => new Date(at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'Africa/Lagos' });

const ORDERS = [
  { ref: 'WA-OR-1358', status: 'confirmed', from: 'WhatsApp', items: '1 item', today: true, time: '07:05', total: '₦3,200' },
  { ref: 'WA-OR-7294', status: 'confirmed', from: 'WhatsApp', items: '2 items', time: '21:47', total: '₦8,400' },
  { ref: 'WA-OR-4816', status: 'processing', from: 'WhatsApp', items: '1 item', time: '20:58', total: '₦5,600' },
  { ref: 'WA-OR-8352', status: 'ready', from: 'Web', items: '2 items', time: '20:21', total: '₦12,300' },
  { ref: 'WA-OR-9057', status: 'delivered', from: 'WhatsApp', items: '1 item', time: '18:40', total: '₦2,500' },
  { ref: 'WA-OR-2670', status: 'delivered', from: 'WhatsApp', items: '2 items', time: '17:12', total: '₦9,800' },
];

const STATUS: Record<string, string> = {
  confirmed: 'bg-blue-100 text-blue-700',
  processing: 'bg-amber-100 text-amber-700',
  ready: 'bg-green-100 text-green-700',
  delivered: 'bg-green-100 text-green-800',
};

const TOTALS = [
  ['Total Orders', '6', 'text-gray-900'],
  // As on the real page, which counts confirmed and processing orders here.
  ['Pending', '3', 'text-amber-600'],
  ["Today's Revenue", '₦3,200', 'text-green-600'],
];
const FILTERS = ['All', 'Pending', 'Confirmed', 'Processing', 'Shipped', 'Ready', 'Delivered', 'Cancelled'];

/** Menu names and icons as they are in the dashboard's own menu. */
const MAIN = [
  ["Overview", "M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v10a1 1 0 01-1 1h-3m-6 0a1 1 0 001-1v-4a1 1 0 011-1h2a1 1 0 011 1v4a1 1 0 001 1m-6 0h6"],
  ["Ace AI Setup", "M9.813 15.904L9 18.75l-.813-2.846a4.5 4.5 0 00-3.09-3.09L2.25 12l2.846-.813a4.5 4.5 0 003.09-3.09L9 5.25l.813 2.846a4.5 4.5 0 003.09 3.09L15.75 12l-2.846.813a4.5 4.5 0 00-3.09 3.09zM18.259 8.715L18 9.75l-.259-1.035a3.375 3.375 0 00-2.455-2.456L14.25 6l1.036-.259a3.375 3.375 0 002.455-2.456L18 2.25l.259 1.035a3.375 3.375 0 002.455 2.456L21.75 6l-1.036.259a3.375 3.375 0 00-2.455 2.456zM16.894 20.567L16.5 21.75l-.394-1.183a2.25 2.25 0 00-1.423-1.423L13.5 18.75l1.183-.394a2.25 2.25 0 001.423-1.423l.394-1.183.394 1.183a2.25 2.25 0 001.423 1.423l1.183.394-1.183.394a2.25 2.25 0 00-1.423 1.423z"],
  ["Users", "M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0z"],
];
const SHOP = [
  ["Chat", "M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z"],
  ["Products", "M20 7l-8-4-8 4m16 0l-8 4m8-4v10l-8 4m0-10L4 7m8 4v10M4 7v10l8 4"],
  ["Delivery riders", "M9 17a2 2 0 11-4 0 2 2 0 014 0zM19 17a2 2 0 11-4 0 2 2 0 014 0zM13 16V6a1 1 0 00-1-1H4a1 1 0 00-1 1v10a1 1 0 001 1h1m8-1a1 1 0 01-1 1H9m4-1V8a1 1 0 011-1h2.586a1 1 0 01.707.293l3.414 3.414a1 1 0 01.293.707V16a1 1 0 01-1 1h-1m-6-1a1 1 0 001 1h1M5 17a2 2 0 104 0m-4 0a2 2 0 114 0m6 0a2 2 0 104 0m-4 0a2 2 0 114 0"],
  ["Promo Codes", "M7 7h.01M7 3h5c.512 0 1.024.195 1.414.586l7 7a2 2 0 010 2.828l-7 7a2 2 0 01-2.828 0l-7-7A2 2 0 013 12V7a4 4 0 014-4z"],
  ["Attendance", "M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4"],
  ["Orders", "M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2"],
];

function MenuItem({ item: [name, path] }: { item: string[] }) {
  const current = name === 'Orders';
  return (
    <span className={`flex items-center gap-3 rounded-lg px-3 py-3 text-sm font-medium ${current ? 'bg-brand text-white' : 'text-gray-600'}`}>
      <svg className="h-5 w-5 shrink-0" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24"><path d={path} /></svg>
      {name}
    </span>
  );
}

const Label = ({ children }: { children: string }) => (
  <span className="mb-1 mt-5 block px-3 py-1 text-[11px] font-semibold uppercase tracking-wider text-gray-500">{children}</span>
);

export default function SampleOrders({ storeOpen }: { storeOpen: boolean }) {
  const now = Date.now();
  // No web orders until shops can have an online store.
  const orders = storeOpen ? ORDERS : ORDERS.map((o) => ({ ...o, from: 'WhatsApp' }));
  return (
    <div role="img" aria-label="The Waaiio orders page with sample orders. Each one shows its number, status, items, time and total." className="h-full font-[family-name:var(--font-inter)]">
      <div aria-hidden="true" className="flex h-full bg-gray-50">
        <div className="hidden w-64 shrink-0 border-r border-gray-200 bg-white px-3 md:block">
          <Image src="/logo.png" alt="" width={145} height={32} className="mx-1 my-5" />
          <div className="mx-1 mb-4 rounded-lg bg-brand-50 px-3 py-2">
            <p className="text-xs font-medium text-brand">Restaurant</p>
            <p className="text-sm font-semibold text-brand">Amaka’s Kitchen</p>
          </div>
          <MenuItem item={['Add Features', 'M13 10V3L4 14h7v7l9-11h-7z']} />
          <Label>Main</Label>
          {MAIN.map((item) => <MenuItem key={item[0]} item={item} />)}
          <Label>Your Business</Label>
          {SHOP.map((item) => <MenuItem key={item[0]} item={item} />)}
        </div>
        <div className="min-w-0 flex-1 px-4 pt-5 md:px-8 md:pt-6">
          <p className="text-2xl font-bold text-gray-900">Orders</p>
          <p className="mt-1 text-sm text-gray-500">Manage orders from your WhatsApp guests</p>
          <div className="mt-6 grid grid-cols-2 gap-4 sm:grid-cols-3">
            {TOTALS.map(([name, value, colour], i) => (
              <div key={name} className={`rounded-xl border border-gray-100 bg-white p-4 ${i === 2 ? 'col-span-2 sm:col-span-1' : ''}`}>
                <p className="text-xs font-medium text-gray-500">{name}</p>
                <p className={`mt-1 text-xl font-bold ${colour}`}>{value}</p>
              </div>
            ))}
          </div>
          <div className="mt-6 flex gap-2 overflow-hidden">
            {FILTERS.map((name, i) => (
              <span key={name} className={`shrink-0 rounded-lg px-3 py-1.5 text-sm font-medium ${i ? 'bg-gray-100 text-gray-600' : 'bg-brand text-white'}`}>{name}</span>
            ))}
          </div>
          <div className="mt-4 hidden items-center gap-2 text-sm text-gray-500 md:flex">
            <span className="flex-1 rounded-lg border border-gray-200 bg-white px-3 py-2">Search by reference, customer, phone...</span>
            <span className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-xs font-medium text-gray-600">Export</span>
          </div>
          <div className="mt-4 space-y-2">
            {orders.map((o) => (
              <div key={o.ref} className="flex items-center justify-between gap-3 rounded-xl border border-gray-100 bg-white p-4">
                <div className="flex min-w-0 items-center gap-4">
                  <span className="hidden h-10 w-10 shrink-0 place-items-center rounded-lg bg-gray-50 text-sm font-bold text-gray-400 sm:grid">#</span>
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-sm font-semibold text-gray-900">{o.ref}</span>
                      <span className={`rounded-full px-2.5 py-1 text-xs font-medium ${STATUS[o.status]}`}>{o.status}</span>
                      <span className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${o.from === 'Web' ? 'bg-brand-50 text-brand' : 'bg-green-50 text-green-700'}`}>{o.from}</span>
                    </div>
                    <p className="mt-0.5 text-xs text-gray-500">{o.items} • {day(o.today ? now : now - DAY)}, {o.time}</p>
                  </div>
                </div>
                <span className="shrink-0 text-sm font-bold text-gray-900">{o.total}</span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
