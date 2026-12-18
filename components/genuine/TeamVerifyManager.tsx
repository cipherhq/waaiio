'use client';

import { useState } from 'react';
import { VerifyManager } from './VerifyManager';

export function TeamVerifyManager({ shops }: { shops: { id: string; name: string }[] }) {
  const [selected, setSelected] = useState(shops[0]?.id || '');
  if (!shops.length) return <section><h1 className="text-xl font-semibold">Waaiio Verify</h1><p className="mt-2 text-sm">You have no eligible Verify businesses.</p></section>;
  return <div className="space-y-5">
    <label className="block text-sm font-medium">Business
      <select className="ml-2 rounded-lg border bg-white px-3 py-2 dark:bg-gray-800" value={selected} onChange={event => setSelected(event.target.value)}>
        {shops.map(shop => <option key={shop.id} value={shop.id}>{shop.name}</option>)}
      </select>
    </label>
    {selected && <VerifyManager key={selected} businessId={selected} />}
  </div>;
}
