'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { ExportStatus, MaskedItem, ProductLine, VerifyAccess, VerifyBatch } from '@/lib/genuine/types';
import { validImportSize } from '@/lib/genuine/limits';
import { hashVerifyFile, uploadVerifyCsv } from '@/lib/genuine/upload';
import { VerifyDashboard } from './VerifyDashboard';
import { PrintBatchLabels } from './PrintBatchLabels';

const panel = 'rounded-xl border border-gray-200 bg-white p-5 dark:border-gray-700 dark:bg-gray-800';
const input = 'w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-900';
const button = 'rounded-lg border border-gray-300 px-3 py-2 text-sm font-medium hover:bg-gray-50 disabled:opacity-50 dark:border-gray-600 dark:hover:bg-gray-700';
const primary = 'rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-white disabled:opacity-50';
const danger = button + ' text-red-700 dark:text-red-300';
const number = (value: number) => value.toLocaleString();
const label = (value: string) => value.replace(/_/g, ' ');

const pendingBatchPhase = (batch: VerifyBatch) => !['completed', 'failed'].includes(batch.phase);
const generationPending = (batch: VerifyBatch) => batch.status !== 'completed' && batch.status !== 'failed';
interface GenerationTracker {
  batchId: string | null;
  pending: boolean;
}
type GenerationFeedback =
  | { scope: string; stage: 'starting' | 'checking' | 'request_failed' | 'unavailable' }
  | { scope: string; stage: 'batch'; batch: VerifyBatch };

function generationMessage(feedback: GenerationFeedback | null): string {
  if (!feedback) return '';
  if (feedback.stage !== 'batch') {
    switch (feedback.stage) {
      case 'starting': return 'Starting code generation…';
      case 'checking': return 'Batch admitted. Checking generation status…';
      case 'request_failed': return 'Could not confirm code generation. Please retry.';
      case 'unavailable': return 'Generation status is unavailable.';
    }
  }
  const batch = feedback.batch;
  if (batch.status === 'completed') return `${number(batch.inserted_rows)} ${batch.inserted_rows === 1 ? 'code' : 'codes'} generated.`;
  if (batch.status === 'failed') return `Generation failed: ${label(batch.failure_reason || 'unknown error')}.`;
  if (batch.status === 'pending') return 'Batch queued for processing.';
  return `Generating codes: ${number(batch.insertion_cursor)} of ${number(batch.total_rows)} processed.`;
}
interface BatchWindow {
  scope: string;
  loadedPages: number;
  requestedPages: number;
  rows: VerifyBatch[];
  epoch: number;
  refreshRequested: boolean;
  running: Promise<void> | null;
  generation: GenerationTracker | null;
}
const newBatchWindow = (scope: string): BatchWindow => ({
  scope, loadedPages: 0, requestedPages: 1, rows: [], epoch: 0, refreshRequested: false, running: null, generation: null,
});

class VerifyUiError extends Error {}
class VerifyRequestError extends Error { constructor(message: string, readonly status: number) { super(message); } }

async function request<T>(businessId: string, op: string, params: Record<string, unknown> = {}, mutation = false): Promise<T> {
  const query = new URLSearchParams({ businessId, op });
  if (!mutation) for (const [key, value] of Object.entries(params)) if (value != null) query.set(key, String(value));
  const response = await fetch('/api/genuine-check' + (mutation ? '' : '?' + query.toString()), {
    method: mutation ? 'POST' : 'GET', cache: 'no-store',
    ...(mutation ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ businessId, op, ...params }) } : {}),
  });
  const result = await response.json();
  if (!response.ok) throw new VerifyRequestError(result.error || 'Verify operation unavailable', response.status);
  return result.data as T;
}

function ProductForm({ line, busy, onSave, onCancel }: {
  line?: ProductLine; busy: boolean; onSave: (data: Record<string, unknown>) => void; onCancel: () => void;
}) {
  const [name, setName] = useState(line?.product_name || '');
  const [batch, setBatch] = useState(line?.batch_label || '');
  const [madeOn, setMadeOn] = useState(line?.made_on || '');
  const [madeAt, setMadeAt] = useState(line?.made_at || '');
  const [precision, setPrecision] = useState<'day' | 'month'>(line?.best_before_precision || 'day');
  const [best, setBest] = useState(line?.best_before_precision === 'month' ? line.best_before?.slice(0, 7) || '' : line?.best_before || '');
  const [note, setNote] = useState(line?.note || '');
  const [placement, setPlacement] = useState<'hidden' | 'visible'>(line?.code_placement || 'hidden');
  const [threshold, setThreshold] = useState(line ? String(line.flag_threshold) : '');
  const [age, setAge] = useState(line?.age_check || false);
  function submit(event: FormEvent) {
    event.preventDefault();
    onSave({ product_name: name, batch_label: batch, made_on: madeOn, made_at: madeAt, best_before: best,
      best_before_precision: precision, note, code_placement: placement, flag_threshold: threshold === '' ? null : Number(threshold), age_check: age });
  }
  return <form className={panel + ' space-y-4'} onSubmit={submit}>
    <h2 className="text-lg font-semibold">{line ? 'Edit product line' : 'Create product line'}</h2>
    <div className="grid gap-4 sm:grid-cols-2">
      <label className="space-y-1 text-sm">Product name <input className={input} value={name} onChange={e => setName(e.target.value)} maxLength={120} required /></label>
      <label className="space-y-1 text-sm">Batch label <input className={input} value={batch} onChange={e => setBatch(e.target.value)} maxLength={60} /></label>
      <label className="space-y-1 text-sm">Made on <input className={input} type="date" value={madeOn} onChange={e => setMadeOn(e.target.value)} /></label>
      <label className="space-y-1 text-sm">Made at <input className={input} value={madeAt} onChange={e => setMadeAt(e.target.value)} maxLength={120} /></label>
      <label className="space-y-1 text-sm">Best-before precision <select className={input} value={precision} onChange={e => { setPrecision(e.target.value as 'day' | 'month'); setBest(''); }}><option value="day">Exact date</option><option value="month">Month and year</option></select></label>
      <label className="space-y-1 text-sm">Best before <input className={input} type={precision === 'month' ? 'month' : 'date'} value={best} onChange={e => setBest(e.target.value)} /></label>
      <label className="space-y-1 text-sm">Code placement <select className={input} value={placement} onChange={e => setPlacement(e.target.value as 'hidden' | 'visible')}><option value="hidden">Hidden under seal or scratch panel</option><option value="visible">Visible on product</option></select></label>
      <label className="space-y-1 text-sm">Flag after distinct checkers <input type="number" min={2} max={1000} className={input} placeholder={placement === 'hidden' ? '2 (default)' : '3 (default)'} value={threshold} onChange={e => setThreshold(e.target.value)} /></label>
    </div>
    <label className="block text-sm">Product note <input className={input} maxLength={300} value={note} onChange={e => setNote(e.target.value)} /></label>
    <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={age} onChange={e => setAge(e.target.checked)} /> Require age confirmation</label>
    <div className="flex gap-2"><button className={primary} disabled={busy} type="submit">Save product line</button><button className={button} type="button" onClick={onCancel}>Cancel</button></div>
  </form>;
}

export function VerifyManager({ businessId, teamLink = false }: { businessId: string; teamLink?: boolean }) {
  const [access, setAccess] = useState<VerifyAccess | null>(null);
  const [dashboardOpen,setDashboardOpen]=useState(false);
  const [lines, setLines] = useState<ProductLine[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [batches, setBatches] = useState<VerifyBatch[]>([]);
  const [batchId, setBatchId] = useState<string | null>(null);
  const [items, setItems] = useState<MaskedItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [form, setForm] = useState<'new' | 'edit' | null>(null);
  const [rows, setRows] = useState('100');
  const [generationFeedback, setGenerationFeedback] = useState<GenerationFeedback | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [uploadProgress, setUploadProgress] = useState(0);
  const pendingBatch = useRef<{ requestId: string; lineId: string; source: 'generated' | 'uploaded'; rows: number; file: File | null; batchId?: string; digest?: string; admissionUncertain?: boolean; upload: { locator?: string; startAttempted?: boolean } } | null>(null);
  const [exportJob, setExportJob] = useState<ExportStatus | null>(null);
  const pendingExports = useRef(new Map<string, string>());
  const currentSelection = useRef({ business: businessId, line: selected, batch: batchId });
  currentSelection.current = { business: businessId, line: selected, batch: batchId };
  const batchPages = useRef<BatchWindow>(newBatchWindow(''));
  const nextBatchCursor = useRef<string | undefined>(undefined);
  const exportStorageKey = 'verify-export-' + businessId + '-' + (selected || '');

  const [moreLines, setMoreLines] = useState(false);
  const [moreBatches, setMoreBatches] = useState(false);
  const [moreItems, setMoreItems] = useState(false);
  const line = lines.find(item => item.id === selected);
  const batch = batches.find(item => item.id === batchId);
  const scopeReady = batchPages.current.scope === businessId + ':' + selected;
  const displayedGeneration = generationFeedback?.scope === businessId + ':' + selected ? generationFeedback : null;
  const awaitingGeneration = !!access?.can_generate && !!displayedGeneration &&
    (displayedGeneration.stage === 'checking' || (displayedGeneration.stage === 'batch' && generationPending(displayedGeneration.batch)));

  const loadLines = useCallback(async (after?: string) => {
    const list = await request<ProductLine[]>(businessId, 'lines', { after });
    if (currentSelection.current.business !== businessId) return;
    setLines(previous => after ? [...previous, ...list] : list);
    setMoreLines(list.length === 50);
    if (!after) setSelected(previous => list.some(item => item.id === previous) ? previous : list[0]?.id || null);
  }, [businessId]);

  const loadBatches = useCallback(async (after?: string, poll = false) => {
    if (!selected || currentSelection.current.business !== businessId || currentSelection.current.line !== selected) return;
    const scope = businessId + ':' + selected;
    // Only the live selection effect owns window creation. A captured
    // callback from an older mutation must never replace the new window.
    if (batchPages.current.scope !== scope) return;
    const cache = batchPages.current;
    if (poll && cache.running) return;
    if (after) {
      if (after !== nextBatchCursor.current) return;
      cache.requestedPages = Math.max(cache.requestedPages, cache.loadedPages + 1);
    }
    cache.refreshRequested = true;
    if (cache.running) return cache.running;
    const inScope = () => batchPages.current === cache &&
      currentSelection.current.business === businessId && currentSelection.current.line === selected;

    // Every refresh is rebuilt from the root using each newly read tail.
    // A load-more tap during a refresh queues one deeper cycle. No overlapping
    // refresh can apply a stale tail or replace a newer window.
    const refresh = async () => {
      while (cache.refreshRequested && inScope()) {
        cache.refreshRequested = false;
        const epoch = ++cache.epoch;
        const target = cache.requestedPages;
        const current = () => inScope() && cache.epoch === epoch;
        const previous = new Map(cache.rows.map(row => [row.id, row]));
        const fresh = new Map<string, VerifyBatch>();
        const visited = new Set<string>();
        let cursor: string | undefined;
        let pages = 0;
        for (let page = 0; page < target; page++) {
          const list = await request<VerifyBatch[]>(businessId, 'batches', {lineId:selected, after:cursor});
          if (!current()) return;
          pages++;
          for (const row of list) fresh.set(row.id, row);
          const tail = list.length === 50 ? list.at(-1)?.id : undefined;
          cursor = tail && !visited.has(tail) ? tail : undefined;
          if (!cursor) break;
          visited.add(cursor);
        }

        // A new admission may push a previously displayed pending job past
        // the refreshed tail. Keep its authoritative scoped status, even when
        // it is outside the window. One exact read per displaced pending row,
        // at most four concurrent requests, and do not advance the page cursor.
        const retained = Array.from(previous.values()).filter(row => pendingBatchPhase(row) && !fresh.has(row.id));
        const attemptedStatuses = new Set<string>();
        const deniedStatuses = new Set<string>();
        async function retain(id: string, row?: VerifyBatch) {
          if (attemptedStatuses.has(id)) return;
          attemptedStatuses.add(id);
          try {
            const verified = await request<VerifyBatch>(businessId, 'batch_status', {lineId:selected,batchId:id});
            if (current() && verified.id === id) fresh.set(id,verified);
          } catch (error) {
            if (!current()) return;
            if (error instanceof VerifyRequestError && (error.status === 403 || error.status === 404)) {
              deniedStatuses.add(id);
            } else {
              // Keep the last known masked row on a transient status failure
              // so a pending job remains eligible for the next poll.
              if (row) fresh.set(id,row);
              setError('Could not refresh progress.');
            }
          }
        }
        for (let index=0; index<retained.length; index+=4) {
          await Promise.all(retained.slice(index,index+4).map(row => retain(row.id,row)));
          if (!current()) return;
        }

        const active = currentSelection.current.batch;
        const selectedRow = active ? previous.get(active) : undefined;
        if (selectedRow && !fresh.has(selectedRow.id)) {
          await retain(selectedRow.id,selectedRow);
          if (!current()) return;
        }
        // Track only the most recent locally admitted generated batch. Its
        // row may be outside the loaded page window, or not visible on the
        // first refresh yet. Reuse the same exact authorized read and cursor.
        const generation = cache.generation;
        if (generation?.batchId && generation.pending) {
          const id = generation.batchId;
          if (!fresh.has(id)) await retain(id,previous.get(id));
          if (!current()) return;
          if (cache.generation === generation) {
            const row = fresh.get(id);
            if (row?.source === 'generated') {
              generation.pending = generationPending(row);
              setGenerationFeedback({ scope, stage: 'batch', batch: row });
            } else if (deniedStatuses.has(id) || row) {
              generation.pending = false;
              setGenerationFeedback({ scope, stage: 'unavailable' });
            }
          }
        }

        // The user may select another visible row while exact status calls
        // are underway. Rebuild once more rather than losing that selection.
        const latestSelection = currentSelection.current.batch;
        if (latestSelection && latestSelection !== active && !fresh.has(latestSelection)) {
          cache.refreshRequested = true;
          continue;
        }

        const merged = Array.from(fresh.values());
        cache.rows = merged;
        cache.loadedPages = pages;
        if (cache.requestedPages === target) cache.requestedPages = pages;
        nextBatchCursor.current = cursor;
        setMoreBatches(!!cursor);
        setBatches(merged);
        setBatchId(previous => merged.some(row => row.id === previous) ? previous : null);
      }
    };
    const task = refresh();
    cache.running = task;
    try { await task; }
    finally { if (cache.running === task) cache.running = null; }
  }, [businessId, selected]);

  const loadItems = useCallback(async (after?: string) => {
    if (!selected || !batchId) return;
    const cache = batchPages.current;
    const current = () => currentSelection.current.business === businessId && currentSelection.current.line === selected &&
      currentSelection.current.batch === batchId && batchPages.current === cache && cache.scope === businessId + ':' + selected;
    if (!current()) return;
    const list = await request<MaskedItem[]>(businessId, 'items', { lineId: selected, batchId, after });
    if (!current()) return;
    setItems(previous => after ? [...previous, ...list] : list);
    setMoreItems(list.length === 50);
  }, [businessId, selected, batchId]);

  const loadAccess = useCallback(async () => {
    const current = await request<VerifyAccess>(businessId, 'access');
    if (currentSelection.current.business !== businessId) return;
    setAccess(current);
    await loadLines();
  }, [businessId, loadLines]);

  useEffect(() => {
    setLoading(true); setError('');
    loadAccess().catch(() => setError('Verify is unavailable for this business.')).finally(() => setLoading(false));
  }, [loadAccess]);
  useEffect(() => {
    const window = newBatchWindow(businessId+':'+selected);
    batchPages.current = window;
    nextBatchCursor.current=undefined;
    setBatches([]); setBatchId(null); setItems([]); setExportJob(null); setForm(null); setGenerationFeedback(null);
    loadBatches().catch(() => { if(batchPages.current===window)setError('Could not load batches.'); });
    return () => { if(batchPages.current===window)batchPages.current=newBatchWindow(''); };
  }, [loadBatches,businessId,selected]);
  useEffect(() => {
    setItems([]);
    if (batch?.status === 'completed') loadItems().catch(() => setError('Could not load inventory.'));
  }, [loadItems, batch?.status]);

  // Rebuild the loaded window while any displayed job is pending. A fresh
  // API authorization is required on each poll and mutation.
  useEffect(() => {
    if (!batches.some(pendingBatchPhase) && !awaitingGeneration) return;
    const window = batchPages.current;
    const interval = setInterval(() => { loadBatches(undefined,true).catch(() => {
      if (batchPages.current === window) setError('Could not refresh progress.');
    }); }, 5000);
    return () => clearInterval(interval);
  }, [batches, loadBatches, awaitingGeneration]);
  // Recheck live roles even if all displayed jobs are terminal.
  useEffect(() => {
    const interval = setInterval(() => {
      request<VerifyAccess>(businessId,'access').then(setAccess).catch(() => {
        setAccess(null); setLines([]); setBatches([]); setItems([]); setExportJob(null);
      });
    }, 15_000);
    return () => clearInterval(interval);
  }, [businessId]);
  // Job IDs are opaque, and never grant access on their own. Retain only the
  // current selection's most recent job ID so refresh can recover its status.
  useEffect(() => {
    if (!access?.can_export || !selected) return;
    let previous: string | null = null;
    try { previous = sessionStorage.getItem(exportStorageKey); } catch { /* Storage may be disabled. */ }
    if (!previous) return;
    let active = true;
    request<ExportStatus>(businessId,'export_status',{ lineId: selected, exportId: previous })
      .then(status => { if (active) setExportJob(status); })
      .catch(() => { try { sessionStorage.removeItem(exportStorageKey); } catch {} });
    return () => { active = false; };
  }, [businessId, selected, access?.can_export, exportStorageKey]);
  const exportId = exportJob?.id;
  useEffect(() => {
    if (!exportId || !selected || exportJob?.state !== 'queued') return;
    const interval = setInterval(() => {
      request<ExportStatus>(businessId, 'export_status', { lineId: selected, exportId }).then(status => { if (currentSelection.current.line === selected) setExportJob(status); }).catch(() => { setExportJob(null); setError('Export is unavailable.'); });
    }, 5000);
    return () => clearInterval(interval);
  }, [businessId, selected, exportId, exportJob?.state]);

  async function action(work: () => Promise<void>, onError: (message: string) => void = setError) {
    setBusy(true); setError(''); setNotice('');
    try { await work(); } catch (err) { onError(err instanceof VerifyRequestError || err instanceof VerifyUiError ? err.message : 'Verify operation temporarily unavailable. Please retry.'); }
    finally { setBusy(false); }
  }

  async function save(details: Record<string, unknown>) {
    await action(async () => {
      await request(businessId, form === 'edit' ? 'edit_line' : 'create_line', { ...details, ...(form === 'edit' ? { lineId: selected } : {}) }, true);
      setForm(null); setNotice('Product line saved.'); await loadAccess();
    });
  }
  async function pendingStatus() {
    const pending=pendingBatch.current;
    if(!pending?.batchId)return null;
    return request<VerifyBatch>(businessId,'batch_status',{lineId:pending.lineId,batchId:pending.batchId});
  }

  async function stopPendingUpload() {
    await action(async()=>{
      const pending=pendingBatch.current;
      if(!pending?.batchId)throw new VerifyUiError('Retry the original admission to confirm its batch before stopping the local attempt.');
      const status=await pendingStatus();
      if(!status)throw new VerifyUiError('Previous batch status could not be verified.');
      if(status.phase==='awaiting_upload' && !window.confirm('Stop retrying this upload locally? The admitted batch stays reserved until its server expiry or cleanup.'))return;
      pendingBatch.current=null;
      setNotice('Previous local upload attempt cleared. Its server batch remains in the batch history.');
      await loadBatches();
    });
  }

  function restorePendingUpload(){
    const pending=pendingBatch.current;
    if(pending?.source==='uploaded'){
      setSelected(pending.lineId);setRows(String(pending.rows));setFile(pending.file);
      setNotice('Previous CSV selected. Choose Upload codes to resume the same attempt.');
    }
  }

  async function submitBatch(source: 'generated' | 'uploaded') {
    const window = batchPages.current;
    const scope = businessId + ':' + selected;
    const generation: GenerationTracker | null = source === 'generated' && selected && window.scope === scope
      ? { batchId: null, pending: true } : null;
    const currentGeneration = () => !!generation && batchPages.current === window &&
      window.generation === generation && currentSelection.current.business === businessId && currentSelection.current.line === selected;
    if (generation) {
      window.generation = generation;
      setGenerationFeedback({ scope, stage: 'starting' });
    }
    await action(async () => {
      if (!selected || !Number.isInteger(Number(rows)) || Number(rows) < 1 || Number(rows) > 5_000_000) throw new VerifyUiError('Enter a code count from 1 to 5,000,000.');
      if (source === 'uploaded' && !file) throw new VerifyUiError('Choose your CSV file.');
      if (source === 'uploaded' && !validImportSize(file?.size)) throw new VerifyUiError('Choose a nonempty CSV within the upload size limit.');
      if (pendingBatch.current?.source==='uploaded' && pendingBatch.current.batchId) {
        const status=await pendingStatus();
        if(status && status.phase!=='awaiting_upload') {
          const prior=pendingBatch.current;
          pendingBatch.current=null;
          if(status.status!=='failed'&&source==='uploaded'&&prior.lineId===selected&&prior.file===file){
            setNotice('Previous batch is already queued or completed.');await loadBatches();return;
          }
        }
      }
      const count = Number(rows);
      if (pendingBatch.current && (pendingBatch.current.lineId !== selected || pendingBatch.current.source !== source ||
        pendingBatch.current.rows !== count || pendingBatch.current.file !== (source === 'uploaded' ? file : null))) {
        throw new VerifyUiError('Retry the previous batch with its original product, count and file before starting a new one.');
      }
      const pending = pendingBatch.current ?? { requestId: crypto.randomUUID(), lineId: selected, source, rows: count,
        file: source === 'uploaded' ? file : null, upload: {} };
      pendingBatch.current = pending;
      if (!pending.batchId) {
        try {
          const admitted = await request<{ batch_id: string }>(businessId, 'admit_batch', {
            lineId: selected, requestId: pending.requestId, source, rows: count, ...(source==='uploaded' ? {bytes:file!.size} : {}),
          }, true);
          pending.batchId = admitted.batch_id;
        } catch (err) {
          // Deterministically refused admission created no batch. A network
          // or service ambiguity retains the idempotency key for safe retry.
          if (err instanceof VerifyRequestError && err.status >= 400 && err.status < 500 && !pending.admissionUncertain) pendingBatch.current = null;
          else pending.admissionUncertain=true;
          throw err;
        }
      }
      if (generation && currentGeneration()) {
        generation.batchId = pending.batchId ?? null;
        generation.pending = !!generation.batchId;
        setGenerationFeedback({ scope, stage: generation.pending ? 'checking' : 'unavailable' });
      }
      if (source === 'uploaded' && file) {
        if (!pending.digest) pending.digest = await hashVerifyFile(file);
        const finalize = () => request(businessId, 'finalize_upload', {
          lineId: selected, batchId: pending.batchId, bytes: file.size, digest: pending.digest,
        }, true);
        let finalized = false;
        if (pending.upload.locator || pending.upload.startAttempted) {
          try { await finalize(); finalized = true; }
          catch (err) {
            if (!(err instanceof VerifyRequestError) || err.status !== 503) throw err;
          }
        }
        if (!finalized) {
          if(pending.upload.startAttempted&&!pending.upload.locator)throw new VerifyUiError('The previous upload session could not be confirmed. Check its status or stop the local attempt before starting another.');
          const grant = await request<Parameters<typeof uploadVerifyCsv>[1]>(businessId, 'upload_token', { lineId: selected, batchId: pending.batchId }, true);
          const digest = await uploadVerifyCsv(file, grant, setUploadProgress, pending.upload);
          if (digest !== pending.digest) throw new VerifyUiError('The selected file changed during upload.');
          await finalize();
        }
        setFile(null);
      }
      pendingBatch.current = null;
      if (source === 'generated') {
        // Admission is complete; polling the admitted batch must not block
        // the next independent generation request.
        void loadBatches().catch(() => { if (currentGeneration()) setError('Could not refresh progress.'); });
        return;
      }
      setNotice('Batch queued for processing.');
      await loadBatches();
    }, generation ? message => {
      if (!currentGeneration()) return;
      if (!generation.batchId) {
        generation.pending = false;
        setGenerationFeedback({ scope, stage: 'request_failed' });
      }
      setError(message);
    } : undefined);
  }

  async function voidResource(op: string, params: Record<string, unknown>, prompt: string) {
    if (!window.confirm(prompt)) return;
    await action(async () => {
      await request(businessId, op, { lineId: selected, ...params }, true);
      setNotice('Inventory status updated.'); await loadLines(); await loadBatches();
      if (batch?.status === 'completed') await loadItems();
    });
  }
  async function startExport(forBatch?: string) {
    await action(async () => {
      const key = selected + ':' + (forBatch || 'all');
      const requestId = pendingExports.current.get(key) || crypto.randomUUID();
      pendingExports.current.set(key, requestId);
      const job = await request<{ export_id?: string }>(businessId, 'request_export', { lineId: selected, batchId: forBatch, requestId }, true);
      if (!job.export_id) { pendingExports.current.delete(key); throw new VerifyUiError('No eligible completed inventory is available.'); }
      const status = await request<ExportStatus>(businessId, 'export_status', { lineId: selected, exportId: job.export_id });
      pendingExports.current.delete(key);
      try { sessionStorage.setItem(exportStorageKey, job.export_id); } catch { /* Storage may be disabled. */ }
      if (currentSelection.current.line === selected) setExportJob(status);
    });
  }
  async function download() {
    await action(async () => {
      const result = await request<{ url: string }>(businessId, 'download_export', { lineId: selected, exportId }, true);
      const link = document.createElement('a');
      link.href = result.url;
      link.rel = 'noreferrer';
      link.click();
    });
  }

  if (loading) return <p role="status" className="p-4">Loading Waaiio Verify…</p>;
  if (!access) return <section className={panel}><h1 className="text-xl font-semibold">Waaiio Verify</h1><p role="alert" className="mt-2 text-sm">{error || 'Verify is unavailable for this business.'}</p></section>;
  if(dashboardOpen)return <VerifyDashboard businessId={businessId} access={access} lines={lines} onBack={()=>setDashboardOpen(false)} />;
  return <div className="space-y-5">
    <header className="flex flex-wrap items-start justify-between gap-3">
      <div><h1 className="text-2xl font-bold">Waaiio Verify</h1><p className="text-sm text-gray-600 dark:text-gray-300">Manage product authenticity codes and printing exports.</p>{teamLink && <a href="/verify/manage" className="text-sm underline">Team management link</a>}</div>
      <div className="flex flex-wrap gap-2"><button className={button} onClick={()=>setDashboardOpen(true)}>Check activity and flags</button>{access.can_create_line && <button className={primary} onClick={() => setForm('new')}>Create product line</button>}</div>
    </header>
    {!access.active_contract && <p role="status" className="rounded-lg border border-amber-400 p-3 text-sm">Historical inventory is available. New code generation and imports are paused.</p>}
    {error && <p role="alert" className="rounded-lg border border-red-300 p-3 text-sm text-red-700 dark:text-red-300">{error}</p>}
    {notice && <p role="status" className="text-sm">{notice}</p>}
    {form && <ProductForm key={form + selected} line={form === 'edit' ? line : undefined} busy={busy} onSave={save} onCancel={() => setForm(null)} />}
    <section className={panel}>
      <h2 className="mb-3 text-lg font-semibold">Product lines</h2>
      {!lines.length && <p className="text-sm">No product lines yet.</p>}
      <ul className="space-y-2">{lines.map(item => <li key={item.id}>
        <button className={button + ' w-full text-left'} aria-pressed={selected === item.id} onClick={() => setSelected(item.id)}><span className="font-semibold">{item.product_name}</span>{item.batch_label && ' · ' + item.batch_label} <span className="ml-2 text-xs capitalize">{item.status}</span></button>
      </li>)}</ul>
      {moreLines && <button className={button + ' mt-3'} onClick={() => action(() => loadLines(lines.at(-1)?.id))}>Load more product lines</button>}
    </section>
    {line && <section className={panel + ' space-y-4'}>
      <h2 className="text-lg font-semibold">{line.product_name}</h2>
      <dl className="grid gap-2 text-sm sm:grid-cols-2">
        <div><dt className="text-gray-500">Batch</dt><dd>{line.batch_label || '—'}</dd></div>
        <div><dt className="text-gray-500">Best before</dt><dd>{line.best_before_precision === 'month' ? line.best_before?.slice(0,7) : line.best_before || '—'}</dd></div>
        <div><dt className="text-gray-500">Code placement</dt><dd className="capitalize">{line.code_placement}</dd></div>
        <div><dt className="text-gray-500">Flag after</dt><dd>{line.flag_threshold} distinct checkers</dd></div>
        <div><dt className="text-gray-500">Manufactured</dt><dd>{[line.made_on,line.made_at].filter(Boolean).join(' · ') || '—'}</dd></div>
        <div><dt className="text-gray-500">Age confirmation</dt><dd>{line.age_check ? 'Required' : 'Not required'}</dd></div>
      </dl>
      {line.note && <p className="text-sm">{line.note}</p>}
      <div className="flex flex-wrap gap-2">
        {access.can_manage_existing && line.status === 'active' && <>
          <button className={button} onClick={() => setForm('edit')}>Edit</button>
          <button className={danger} disabled={busy} onClick={() => voidResource('void_line', { generation: line.admission_generation, archive: false }, 'Void all current codes? This cannot be undone.')}>Void current codes</button>
          <button className={danger} disabled={busy} onClick={() => voidResource('void_line', { generation: line.admission_generation, archive: true }, 'Archive this line and void its current codes?')}>Archive line</button>
        </>}
        {access.can_export && <button className={button} disabled={busy || (!moreBatches && !batches.some(item => item.status === 'completed'))} onClick={() => startExport()}>Export completed codes</button>}
      </div>
      {access.can_generate && line.status === 'active' && <div className="space-y-3 border-t pt-4">
        <h3 className="font-semibold">Add codes</h3>
        <label className="block max-w-xs text-sm">Number of codes (maximum 5,000,000)<input className={input} type="number" min={1} max={5_000_000} value={rows} onChange={e => setRows(e.target.value)} /></label>
        <div className="space-y-2">
          <button className={primary} disabled={busy || !scopeReady} aria-describedby="verify-generation-status" onClick={() => submitBatch('generated')}>Generate codes</button>
          <p id="verify-generation-status" role="status" aria-live="polite" aria-atomic="true" className="text-sm">{generationMessage(displayedGeneration)}</p>
          {displayedGeneration?.stage === 'batch' && displayedGeneration.batch.status === 'inserting' &&
            <progress className="w-full" aria-label="Generation progress" max={Math.max(1,displayedGeneration.batch.total_rows)} value={displayedGeneration.batch.insertion_cursor} />}
        </div>
        <div className="space-y-2">
          <label className="block text-sm">Import CSV (first row must be code)<input className={input} type="file" accept=".csv,text/csv" onChange={e => { setFile(e.target.files?.[0] || null); setUploadProgress(0); }} /></label>
          {file && uploadProgress > 0 && <progress className="w-full" aria-label="Upload progress" max={file.size} value={uploadProgress} />}
          <button className={button} disabled={busy || !file} onClick={() => submitBatch('uploaded')}>Upload codes</button>
        </div>
      </div>}
      {pendingBatch.current?.source==='uploaded' && <div className="flex flex-wrap gap-2 text-sm">
        <button className={button} disabled={busy} onClick={restorePendingUpload}>Retry previous upload</button>
        <button className={button} disabled={busy} onClick={stopPendingUpload}>Stop local upload attempt</button>
      </div>}
      <h3 className="border-t pt-4 font-semibold">Code batches</h3>
      {access.can_export && batches.some(item => item.status === 'completed') && <p className="text-sm">Choose Printer export on a completed batch to prepare its CSV and printable QR labels.</p>}
      {batches.length === 0 && <p className="text-sm">No batches yet.</p>}
      <ul className="space-y-3">{batches.map(item => <li key={item.id} className="space-y-2 rounded-lg border p-3 text-sm dark:border-gray-700">
        <div className="flex flex-wrap justify-between gap-2"><span className="font-medium capitalize">{item.source} · {number(item.total_rows)} codes</span><span>{item.logical_void ? 'Voided' : label(item.status)}</span></div>
        {item.status !== 'completed' && item.status !== 'failed' && <><p role="status">{label(item.phase)} · {number(item.phase === 'validating' ? item.scan_cursor : item.insertion_cursor)} processed</p><progress className="w-full" aria-label="Batch progress" max={Math.max(1,item.total_rows)} value={item.phase === 'validating' ? item.scan_cursor : item.insertion_cursor} /></>}
        {item.status === 'failed' && <div role="status"><p>Failed: {label(item.failure_reason || 'unknown error')}. {number(item.error_count)} {item.failure_reason==='invalid_csv_structure' ? 'known errors before the unclosed record' : 'errors'}.</p>{item.error_rows && <ul>{item.error_rows.map((row,index) => <li key={index}>Row {row.row} · {label(row.reason)}</li>)}</ul>}</div>}
        {item.status === 'completed' && <div className="flex flex-wrap gap-2">
          <button className={button} aria-pressed={item.id === batchId} onClick={() => setBatchId(item.id)}>View masked inventory</button>
          {access.can_manage_existing && !item.logical_void && <button className={danger} disabled={busy} onClick={() => voidResource('void_batch', { batchId: item.id }, 'Void this entire batch? This cannot be undone.')}>Void batch</button>}
          {access.can_export && <button className={button} disabled={busy} onClick={() => startExport(item.id)}>Printer export</button>}
        </div>}
      </li>)}</ul>
      {moreBatches && <button className={button} disabled={busy} onClick={() => action(() => loadBatches(nextBatchCursor.current))}>Load more batches</button>}
      {batch && <div className="space-y-3 border-t pt-4"><h3 className="font-semibold">Masked inventory</h3>
        {!items.length && <p className="text-sm">No completed inventory found.</p>}
        {items.length > 0 && <div className="overflow-x-auto"><table className="w-full text-left text-sm"><thead><tr><th className="p-2">Code</th><th className="p-2">Checkers</th><th className="p-2">Status</th><th className="p-2">Action</th></tr></thead><tbody>{items.map(item => <tr key={item.id} className="border-t"><td className="p-2 font-mono">••••{item.display_suffix}</td><td className="p-2">{item.distinct_checkers}</td><td className="p-2">{item.status === 'void' ? 'Voided' : item.review_state}</td><td className="p-2">{access.can_manage_existing && item.status === 'active' && <button className={danger} disabled={busy} aria-label={'Void code ending ' + item.display_suffix} onClick={() => voidResource('void_item', { batchId, itemId: item.id }, 'Void this code? This cannot be undone.')}>Void</button>}</td></tr>)}</tbody></table></div>}
        {moreItems && <button className={button} onClick={() => action(() => loadItems(items.at(-1)?.id))}>Load more codes</button>}
      </div>}
      {exportJob && access.can_export && <div className="space-y-2 rounded-lg border p-4 text-sm"><h3 className="font-semibold">Printer export</h3>
        <p role="status">{label(exportJob.state)} · {number(exportJob.exported_rows)} of {number(exportJob.expected_rows)} completed codes</p>
        <p>Includes eligible historical codes. Voided or archived codes are retained in history and may no longer verify.</p>
        <progress className="w-full" aria-label="Export progress" value={exportJob.exported_rows} max={Math.max(1,exportJob.expected_rows)} />
        <p>Expires {new Date(exportJob.expires_at).toLocaleString()}</p>
        {exportJob.link_available && <button className={primary} disabled={busy} onClick={download}>Download printer CSV</button>}
        {exportJob.link_available && exportJob.state === 'complete' && exportJob.batch_id && selected && exportJob.line_id === selected && access.owner && <PrintBatchLabels
          key={businessId + ':' + selected + ':' + exportJob.batch_id + ':' + exportJob.id + ':' + line.code_placement}
          businessId={businessId} lineId={selected} batchId={exportJob.batch_id} exportId={exportJob.id}
          expectedRows={exportJob.expected_rows} placement={line.code_placement} disabled={busy} />}
      </div>}
    </section>}
  </div>;
}
