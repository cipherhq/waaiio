'use client';

import { useEffect, useId, useRef, useState } from 'react';

const field = 'rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-900';
const button = 'rounded-lg border border-gray-300 px-3 py-2 text-sm font-medium hover:bg-gray-50 disabled:opacity-50 dark:border-gray-600 dark:hover:bg-gray-700';
const primary = 'rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-white disabled:opacity-50';
const MAX_LABELS = 250;

interface PrintProps {
  businessId: string;
  lineId: string;
  batchId: string;
  exportId: string;
  expectedRows: number;
  placement: 'hidden' | 'visible';
  disabled: boolean;
}

function errorMessage(status: number) {
  if (status === 422) return 'Labels do not fit. Choose a larger label or fewer labels per file.';
  if (status === 400) return 'Print request expired or unavailable. Start over to print again.';
  if (status === 403 || status === 404) return 'Print access is unavailable.';
  return 'Printer labels unavailable. Create a fresh batch printer export and try again.';
}

export function PrintBatchLabels({ businessId, lineId, batchId, exportId, expectedRows, placement, disabled }: PrintProps) {
  const id = useId();
  const [size, setSize] = useState<'small' | 'medium' | 'large'>('medium');
  const [layout, setLayout] = useState<'sheet' | 'individual'>('sheet');
  const [paper, setPaper] = useState<'a4' | 'letter'>('a4');
  const [count, setCount] = useState(String(Math.min(MAX_LABELS, expectedRows)));
  const [through, setThrough] = useState(0);
  const [cursor, setCursor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  const urls = useRef(new Set<string>());
  const active = useRef(true);
  const validCount = Number.isInteger(Number(count)) && Number(count) >= 1 && Number(count) <= MAX_LABELS;
  const complete = through >= expectedRows;

  // The parent keys this panel by the exact export/business/line/batch and
  // placement. A revoked or changed selection aborts all old delivery work.
  useEffect(() => {
    active.current = true;
    const downloadUrls = urls.current;
    return () => {
      active.current = false;
      request.current?.abort();
      request.current = null;
      for (const url of downloadUrls) URL.revokeObjectURL(url);
      downloadUrls.clear();
    };
  }, []);

  async function download(format: 'pdf' | 'png') {
    if (disabled || request.current || complete || (format === 'pdf' && !validCount)) return;
    const controller = new AbortController();
    request.current = controller;
    const current = () => active.current && request.current === controller && !controller.signal.aborted;
    const requested = format === 'png' ? 1 : Number(count);
    setBusy(true); setError(''); setMessage('');
    try {
      const response = await fetch('/api/genuine-check', {
        method: 'POST', cache: 'no-store', signal: controller.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          businessId, lineId, batchId, exportId, op: 'print_export',
          size, layout, paper, count: requested, format, cursor,
        }),
      });
      if (!current()) return;
      if (!response.ok) { setError(errorMessage(response.status)); return; }
      const contentType = format === 'pdf' ? 'application/pdf' : 'image/png';
      const printed = Number(response.headers.get('X-Verify-Printed-Rows'));
      const nextThrough = Number(response.headers.get('X-Verify-Printed-Through'));
      const nextCursor = response.headers.get('X-Verify-Next-Cursor');
      if (response.headers.get('Content-Type')?.split(';')[0] !== contentType ||
          !Number.isSafeInteger(printed) || printed !== Math.min(requested, expectedRows - through) ||
          !Number.isSafeInteger(nextThrough) || nextThrough !== through + printed || nextThrough > expectedRows ||
          (nextThrough < expectedRows) !== !!nextCursor ||
          (nextCursor && (nextCursor.length > 300 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(nextCursor)))) {
        setError(errorMessage(503)); return;
      }
      const blob = await response.blob();
      if (!current()) return;
      if (!blob.size || blob.size > 4_000_000) { setError(errorMessage(503)); return; }
      // Raw codes are present only inside the private downloaded binary.
      // The DOM has a temporary Blob URL and contains no code or QR payload.
      const url = URL.createObjectURL(blob);
      urls.current.add(url);
      const link = document.createElement('a');
      link.href = url;
      link.download = format === 'pdf' ? 'verify-labels.pdf' : 'verify-code-qr.png';
      link.rel = 'noreferrer';
      try { link.click(); }
      finally {
        window.setTimeout(() => {
          if (urls.current.delete(url)) URL.revokeObjectURL(url);
        }, 1000);
      }
      setCursor(nextCursor); setThrough(nextThrough);
      setMessage(`Prepared ${printed.toLocaleString()} ${printed === 1 ? 'code' : 'codes'} for download.`);
    } catch {
      if (current()) setError(errorMessage(503));
    } finally {
      if (current()) { request.current = null; setBusy(false); }
    }
  }

  function cancelDownload() {
    if (!request.current) return;
    request.current.abort();
    request.current = null;
    setBusy(false); setMessage('Download canceled.'); setError('');
  }

  function startOver() {
    if (busy || disabled) return;
    setCursor(null); setThrough(0); setMessage('Ready to print from the first code.'); setError('');
  }

  return <section className="space-y-3 rounded-lg border p-3" aria-labelledby={id + '-heading'}>
    <h4 id={id + '-heading'} className="font-semibold">Print QR labels</h4>
    <div className="grid gap-2 sm:grid-cols-2">
      <label className="flex flex-col gap-1">Label size
        <select className={field} value={size} disabled={disabled || busy} onChange={e => setSize(e.target.value as typeof size)}>
          <option value="small">Small — 35 × 45 mm</option>
          <option value="medium">Medium — 50 × 60 mm</option>
          <option value="large">Large — 70 × 85 mm</option>
        </select>
      </label>
      <label className="flex flex-col gap-1">PDF layout
        <select className={field} value={layout} disabled={disabled || busy} onChange={e => setLayout(e.target.value as typeof layout)}>
          <option value="sheet">Grouped labels on a sheet</option>
          <option value="individual">Individual actual-size label pages</option>
        </select>
      </label>
      <label className="flex flex-col gap-1">Paper size
        <select className={field} value={paper} disabled={disabled || busy || layout === 'individual'} onChange={e => setPaper(e.target.value as typeof paper)}>
          <option value="a4">A4</option>
          <option value="letter">US Letter</option>
        </select>
      </label>
      <label className="flex flex-col gap-1">Labels in next PDF (1–250)
        <input className={field} type="number" min={1} max={MAX_LABELS} value={count} disabled={disabled || busy} onChange={e => setCount(e.target.value)} />
      </label>
    </div>
    <p>Print PDFs on white label stock at actual size (100%) without fit-to-page. Test a printed QR with your phone before printing the rest.</p>
    {placement === 'hidden' && <p role="note">Apply an opaque scratch-off coating or seal over the dashed cover area to conceal both the QR and manual code. The PDF prints the codes and does not conceal them.</p>}
    <p>QR images contain one code at a time. Use the printable label PDF if you also need its manual code.</p>
    <p>Codes may later be voided or archived. Check your current inventory before applying historical labels.</p>
    <p role="status" aria-live="polite" aria-atomic="true">{busy ? 'Preparing private download…' : message} {through.toLocaleString()} of {expectedRows.toLocaleString()} codes prepared.</p>
    {error && <p role="alert" className="text-red-700 dark:text-red-300">{error}</p>}
    <div className="flex flex-wrap gap-2">
      <button type="button" className={primary} disabled={disabled || busy || complete || !validCount} onClick={() => void download('pdf')}>Download next label PDF</button>
      <button type="button" className={button} disabled={disabled || busy || complete} onClick={() => void download('png')}>Download next QR image</button>
      {busy && <button type="button" className={button} onClick={cancelDownload}>Cancel download</button>}
      <button type="button" className={button} disabled={disabled || busy || through === 0} onClick={startOver}>Start over</button>
    </div>
  </section>;
}
