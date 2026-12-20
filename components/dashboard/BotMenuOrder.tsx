'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { CAPABILITIES, isSelfServiceCapabilityId, type CapabilityId } from '@/lib/capabilities/types';

interface MenuItem {
  id: string;
  kind: 'capability' | 'custom_flow';
  title: string;
  capability?: CapabilityId;
  defaultLabel?: string;
  customLabel?: string | null;
}

interface MenuOrder {
  items: MenuItem[];
  unavailable: Array<{ id: string; title: string }>;
  revision: string;
}

const PAGE_SIZE = 8;
const BUTTON_CLASS = 'rounded-lg border border-gray-300 px-3 py-1.5 text-sm text-gray-600 transition hover:bg-gray-100 disabled:opacity-40 disabled:cursor-not-allowed';
const CAP_MAP = new Map<string, (typeof CAPABILITIES)[number]>(CAPABILITIES.map(capability => [capability.id, capability]));

export function BotMenuOrder({ businessId }: { businessId: string }) {
  const [menu, setMenu] = useState<MenuOrder | null>(null);
  const [page, setPage] = useState(1);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [needsReload, setNeedsReload] = useState(false);
  const [dragId, setDragId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const pending = useRef(false);
  const requestController = useRef<AbortController | null>(null);
  const menuUrl = `/api/capabilities/menu-order?businessId=${encodeURIComponent(businessId)}`;

  const loadMenu = useCallback(async (signal?: AbortSignal, notice?: string) => {
    setBusy(true);
    setError(null);
    setStatus(null);
    try {
      const response = await fetch(menuUrl, { signal, cache: 'no-store' });
      if (!response.ok) throw new Error('Unable to load menu order');
      const next: MenuOrder = await response.json();
      if (signal?.aborted) return false;
      setMenu(next);
      setPage(current => Math.min(current, Math.max(1, Math.ceil(next.items.length / PAGE_SIZE))));
      setNeedsReload(false);
      setError(notice || null);
      return true;
    } catch {
      if (signal?.aborted) return false;
      setNeedsReload(true);
      setError(notice ? `${notice} Reload the menu to try again.` : 'Unable to load the bot menu. Please try again.');
      return false;
    } finally {
      if (!signal?.aborted) setBusy(false);
    }
  }, [menuUrl]);

  useEffect(() => {
    const controller = new AbortController();
    requestController.current = controller;
    void loadMenu(controller.signal);
    return () => controller.abort();
  }, [loadMenu]);

  async function moveItem(id: string, destination: number) {
    if (!menu || pending.current || busy || needsReload) return;
    const from = menu.items.findIndex(item => item.id === id);
    if (from < 0 || destination < 0 || destination >= menu.items.length || from === destination) return;
    const items = [...menu.items];
    const [moved] = items.splice(from, 1);
    items.splice(destination, 0, moved);
    const signal = requestController.current?.signal;
    pending.current = true;
    setBusy(true);
    setError(null);
    setStatus(null);
    setMenu({ ...menu, items });
    setPage(Math.floor(destination / PAGE_SIZE) + 1);
    try {
      const response = await fetch('/api/capabilities/menu-order', {
        method: 'POST',
        signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ businessId, order: items.map(item => item.id), revision: menu.revision }),
      });
      if (signal?.aborted) return;
      if (response.status === 409) {
        setMenu(menu);
        await loadMenu(signal, 'The menu changed since it was loaded. Review the latest order and try your move again.');
        return;
      }
      if (!response.ok) throw new Error('Unable to save menu order');
      const next: MenuOrder = await response.json();
      if (signal?.aborted) return;
      setMenu(next);
      setPage(current => Math.min(current, Math.max(1, Math.ceil(next.items.length / PAGE_SIZE))));
      setStatus('Menu order saved.');
    } catch {
      if (signal?.aborted) return;
      setMenu(menu);
      setPage(page);
      setError('Could not save the menu order. Reload to check the saved order before trying again.');
      setNeedsReload(true);
    } finally {
      pending.current = false;
      if (!signal?.aborted) setBusy(false);
    }
  }

  async function saveLabel(item: MenuItem, input: HTMLInputElement) {
    const trimmed = input.value.trim();
    const newLabel = !trimmed || trimmed === item.defaultLabel ? null : trimmed;
    // Restore the committed label while the save is pending, including on failure.
    input.value = item.title;
    if (!menu || !item.capability || pending.current || busy || needsReload || newLabel === (item.customLabel || null)) return;
    const signal = requestController.current?.signal;
    pending.current = true;
    setBusy(true);
    setError(null);
    setStatus(null);
    try {
      const response = await fetch('/api/capabilities/toggle', {
        method: 'POST',
        signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ businessId, capability: item.capability, custom_label: newLabel }),
      });
      if (signal?.aborted) return;
      if (!response.ok) throw new Error('Unable to save label');
      // Refresh the canonical menu and its revision with the saved capability label.
      setMenu({ ...menu, items: menu.items.map(row => row.id === item.id
        ? { ...row, title: newLabel || item.defaultLabel || item.title, customLabel: newLabel }
        : row) });
      if (await loadMenu(signal)) setStatus('Menu label saved.');
    } catch {
      if (signal?.aborted) return;
      setError('Could not save the label. Reload to check the saved menu before trying again.');
      setNeedsReload(true);
    } finally {
      pending.current = false;
      if (!signal?.aborted) setBusy(false);
    }
  }

  function clearDrag() {
    setDragId(null);
    setDragOverId(null);
  }

  const disabled = busy || needsReload;
  const items = menu?.items || [];
  const totalPages = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
  const firstIndex = (page - 1) * PAGE_SIZE;
  const visibleItems = items.slice(firstIndex, firstIndex + PAGE_SIZE);

  return (
    <section className="mt-8 rounded-xl border border-gray-100 bg-white p-6" aria-labelledby="bot-menu-order-heading">
      <h2 id="bot-menu-order-heading" className="text-lg font-bold text-gray-900">Bot Menu Order</h2>
      <p className="mt-0.5 text-sm text-gray-500">
        Drag or use the move buttons to reorder your WhatsApp menu. Edit standard option labels here.
      </p>
      {(busy || status) && <p role="status" className="mt-2 text-sm text-brand">{busy ? (menu ? 'Saving or refreshing menu...' : 'Loading menu...') : status}</p>}
      {error && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <p role="alert" className="text-sm text-red-600">{error}</p>
          {needsReload && <button type="button" disabled={busy} className={BUTTON_CLASS} onClick={() => void loadMenu(requestController.current?.signal)}>Reload menu</button>}
        </div>
      )}
      {menu && (
        <>
          {items.length === 0 && <p className="mt-4 text-sm text-gray-500">No menu options available yet.</p>}
          <ol start={firstIndex + 1} className="mt-4 space-y-1">
            {visibleItems.map((item, pageIndex) => {
              const index = firstIndex + pageIndex;
              const editable = item.kind === 'capability' && item.capability && isSelfServiceCapabilityId(item.capability) && item.defaultLabel;
              const icon = item.capability ? CAP_MAP.get(item.capability)?.icon : '🧩';
              return (
                <li
                  key={item.id}
                  draggable={!disabled}
                  onDragStart={e => {
                    if (disabled) { e.preventDefault(); return; }
                    setDragId(item.id);
                    e.dataTransfer.effectAllowed = 'move';
                    e.dataTransfer.setData('text/plain', item.id);
                  }}
                  onDragOver={e => {
                    if (!dragId || disabled) return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'move';
                    setDragOverId(item.id);
                  }}
                  onDragLeave={() => setDragOverId(null)}
                  onDrop={e => {
                    e.preventDefault();
                    const id = dragId;
                    clearDrag();
                    if (id) void moveItem(id, index);
                  }}
                  onDragEnd={clearDrag}
                  className={`flex items-center gap-2 rounded-lg border px-3 py-3 sm:gap-3 sm:px-4 ${disabled ? '' : 'cursor-grab'} ${
                    dragId === item.id ? 'border-brand opacity-40' : dragOverId === item.id ? 'border-brand bg-brand-50' : 'border-gray-200 bg-gray-50'
                  }`}
                >
                  <span aria-hidden="true" className="text-lg font-bold text-gray-400">≡</span>
                  <span aria-hidden="true" className="w-5 text-center text-xs font-bold text-gray-400">{index + 1}.</span>
                  <div className="min-w-0 flex-1">
                    {editable ? (
                      <>
                        <input
                          key={item.title}
                          type="text"
                          aria-label={`Menu label for ${item.defaultLabel}`}
                          defaultValue={item.title}
                          disabled={disabled}
                          onBlur={e => void saveLabel(item, e.currentTarget)}
                          onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                          onDragStart={e => e.stopPropagation()}
                          draggable={false}
                          maxLength={24}
                          className="w-full rounded border border-transparent bg-transparent px-2 py-0.5 text-sm font-medium text-gray-900 outline-none hover:border-gray-300 focus:border-brand focus:bg-white disabled:opacity-60"
                        />
                        {item.customLabel && <p className="pl-2 text-xs text-gray-500">Default: {item.defaultLabel}</p>}
                      </>
                    ) : (
                      <>
                        <p className="break-words px-2 py-0.5 text-sm font-medium text-gray-900">{item.title}</p>
                        {item.kind === 'custom_flow' && <p className="pl-2 text-xs text-gray-500">Custom flow</p>}
                      </>
                    )}
                  </div>
                  {icon && <span aria-hidden="true" className="hidden text-lg sm:inline">{icon}</span>}
                  <button type="button" aria-label={`Move ${item.title} up`} title="Move up" disabled={disabled || index === 0} className={BUTTON_CLASS} onClick={() => void moveItem(item.id, index - 1)}>↑</button>
                  <button type="button" aria-label={`Move ${item.title} down`} title="Move down" disabled={disabled || index === items.length - 1} className={BUTTON_CLASS} onClick={() => void moveItem(item.id, index + 1)}>↓</button>
                </li>
              );
            })}
          </ol>
          {totalPages > 1 && (
            <nav aria-label="Bot menu order pages" className="mt-4 flex items-center justify-between gap-2 text-sm">
              <button type="button" className={BUTTON_CLASS} onClick={() => setPage(current => current - 1)} disabled={busy || page === 1}>Previous</button>
              <span aria-live="polite" className="text-center text-gray-500">Page {page} of {totalPages} · {firstIndex + 1}–{firstIndex + visibleItems.length} of {items.length}</span>
              <button type="button" className={BUTTON_CLASS} onClick={() => setPage(current => current + 1)} disabled={busy || page === totalPages}>Next</button>
            </nav>
          )}
          {menu.unavailable.length > 0 && (
            <div className="mt-5 rounded-lg border border-amber-200 bg-amber-50 p-3">
              <h3 className="text-sm font-medium text-amber-800">Unavailable menu options</h3>
              <p className="mt-1 text-xs text-amber-800">These options are hidden until their required setup is complete.</p>
              <ul className="mt-2 space-y-1 text-sm text-amber-800">
                {menu.unavailable.map(item => <li key={item.id}>{item.title}</li>)}
              </ul>
            </div>
          )}
          <div className="mt-5 rounded-lg border border-dashed border-gray-200 bg-gray-50/50 p-3">
            <h3 className="text-sm font-medium text-gray-600">Automatic options</h3>
            <p className="mt-1 text-xs text-gray-500">My Account, Find a business, offers and updates, managed verification, and language selection appear when applicable.</p>
          </div>
        </>
      )}
    </section>
  );
}
