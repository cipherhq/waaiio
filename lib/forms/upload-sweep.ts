// Public form upload sweep (M634). Run daily by /api/cron/form-upload-sweep.
// Modelled on lib/custom-flow-responses/upload-sweep.ts.
import type { SupabaseClient } from '@supabase/supabase-js';
import { logger } from '@/lib/logger';
import { reportFailure } from '@/lib/observability/report-failure';
import { PRIVATE_UPLOADS_BUCKET } from '@/lib/storage/private-uploads';
import { FORM_TOKEN_RE } from '@/lib/forms/form-uploads';

const JOB = 'form-upload-sweep';
/** Unconfirmed uploads younger than this are never touched, so an upload in progress is safe. */
export const GRACE_MS = 24 * 60 * 60 * 1000;
/**
 * Confirmed uploads younger than this are never touched. A confirmed name is given by
 * a rename (move) shortly after the upload, and the object's created_at may stay at
 * the upload time, so confirmed files get twice the window (and the later of
 * created_at and updated_at counts), leaving a form being filled in a full day.
 */
export const CONFIRMED_GRACE_MS = 48 * 60 * 60 * 1000;
const PAGE = 1000;
const REMOVE_CHUNK = 100;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/** A confirmed upload: <field>-<uuid>.<ext>. */
const VERIFIED_NAME = new RegExp(`^([A-Za-z0-9_-]{1,60})-${UUID}\\.(jpg|png|webp|heic|pdf)$`);
/** An upload that was never confirmed: <field>-<uuid>-upload.<ext>. No answer can point at one. */
const PENDING_NAME = new RegExp(`^[A-Za-z0-9_-]{1,60}-${UUID}-upload\\.(jpg|png|webp|heic|pdf)$`);
/** Per-run caps; the time budget keeps the run inside the route's 60 s limit. Tests lower them. */
export const SWEEP_LIMITS = { maxDeletes: 10_000, maxListCalls: 5000, maxLookups: 10_000, timeBudgetMs: 45_000 };

type Entry = { name: string; id: string | null; created_at?: string | null; updated_at?: string | null };
export interface SweepCounts { businesses: number; checked: number; deleted: number; kept_referenced: number; kept_recent: number; skipped: number; failed: number }
export type SweepResult = SweepCounts & { complete: boolean; root_failed?: true };

class Budget {
  lists = 0;
  lookups = 0;
  constructor(private readonly started: number) {}
  get exhausted() {
    return this.lists >= SWEEP_LIMITS.maxListCalls || this.lookups >= SWEEP_LIMITS.maxLookups
      || Date.now() - this.started > SWEEP_LIMITS.timeBudgetMs;
  }
}

/**
 * A file a customer uploaded to a public form stays in the private bucket when the
 * form is never submitted (or the upload was never confirmed). This deletes such
 * files: only objects under <business>/form-uploads/<token>/ shaped exactly like the
 * upload route's names, and
 * - an unconfirmed (`-upload`) file over 24 hours old, since submit never accepts one;
 * - a confirmed file over 48 hours old, only when no form response of that business
 *   has it as the answer to its field.
 * Anything uncertain (a failed lookup or list) is kept. Logs carry counts only,
 * never paths.
 */
export async function sweepOrphanedFormUploads(service: SupabaseClient): Promise<SweepResult> {
  const now = Date.now();
  const budget = new Budget(now);
  const counts: SweepCounts = { businesses: 0, checked: 0, deleted: 0, kept_referenced: 0, kept_recent: 0, skipped: 0, failed: 0 };

  const root = await listAll(service, '', budget);
  if (!root) {
    counts.failed++;
    reportFailure(new Error('root list failed'), { area: 'cron', op: 'list_root', job: JOB });
    return { ...counts, complete: false, root_failed: true };
  }
  // Folders only; the shared voice-note folder and anything else are not businesses.
  const businesses = root.entries.filter(e => e.id === null && UUID_RE.test(e.name)).map(e => e.name);
  counts.skipped += root.entries.length - businesses.length;
  const start = businesses.length ? Math.floor(Math.random() * businesses.length) : 0;
  let complete = root.complete;
  for (let i = 0; i < businesses.length; i++) {
    if (budget.exhausted || counts.deleted >= SWEEP_LIMITS.maxDeletes) { complete = false; break; }
    const businessId = businesses[(start + i) % businesses.length];
    counts.businesses++;
    if (!(await sweepBusiness(service, businessId, now, budget, counts))) complete = false;
  }
  logger.info('[FORM-UPLOAD-SWEEP] done', { ...counts, complete });
  return { ...counts, complete };
}

/** Sweeps one business's form-uploads folder. Returns false when it stopped early. */
async function sweepBusiness(service: SupabaseClient, businessId: string, now: number, budget: Budget, counts: SweepCounts): Promise<boolean> {
  const tokens = await listAll(service, `${businessId}/form-uploads`, budget);
  if (!tokens) { failed(counts, businessId, 'list_business'); return true; }
  for (const entry of tokens.entries) {
    if (entry.id !== null || !FORM_TOKEN_RE.test(entry.name)) { counts.skipped++; continue; }
    if (budget.exhausted || counts.deleted >= SWEEP_LIMITS.maxDeletes) return false;
    const folder = `${businessId}/form-uploads/${entry.name}`;
    const listed = await listAll(service, folder, budget);
    if (!listed) { failed(counts, businessId, 'list_form'); continue; }
    const orphans: string[] = [];
    for (const file of listed.entries) {
      if (budget.exhausted) return false;
      const pending = file.id !== null && PENDING_NAME.test(file.name);
      const verified = file.id !== null ? VERIFIED_NAME.exec(file.name) : null;
      if (!pending && !verified) { counts.skipped++; continue; }
      counts.checked++;
      const created = Date.parse(file.created_at ?? '');
      const updated = Date.parse(file.updated_at ?? '');
      const newest = Number.isFinite(updated) ? Math.max(created, updated) : created;
      if (!Number.isFinite(newest) || now - newest < (verified ? CONFIRMED_GRACE_MS : GRACE_MS)) { counts.kept_recent++; continue; }
      const path = `${folder}/${file.name}`;
      if (verified) {
        const referenced = await isReferenced(service, businessId, verified[1], path, budget);
        if (referenced === null) { failed(counts, businessId, 'lookup'); continue; }
        if (referenced) { counts.kept_referenced++; continue; }
      }
      orphans.push(path);
      // Never plan more deletes than the run's cap allows.
      if (counts.deleted + orphans.length >= SWEEP_LIMITS.maxDeletes) break;
    }
    await remove(service, businessId, orphans, counts);
    if (!listed.complete || counts.deleted >= SWEEP_LIMITS.maxDeletes) return false;
  }
  return tokens.complete;
}

/** Whether any response of the business answers `fieldId` with exactly `path`; null when unsure. */
async function isReferenced(service: SupabaseClient, businessId: string, fieldId: string, path: string, budget: Budget): Promise<boolean | null> {
  budget.lookups++;
  try {
    const { data, error } = await service.from('form_responses').select('id')
      .eq('business_id', businessId).contains('answers', { [fieldId]: path }).limit(1);
    if (error || !data) return null;
    return data.length > 0;
  } catch {
    return null;
  }
}

async function remove(service: SupabaseClient, businessId: string, paths: string[], counts: SweepCounts): Promise<void> {
  for (let i = 0; i < paths.length; i += REMOVE_CHUNK) {
    const { data: removed, error } = await service.storage.from(PRIVATE_UPLOADS_BUCKET).remove(paths.slice(i, i + REMOVE_CHUNK));
    if (error) { failed(counts, businessId, 'remove', error); continue; }
    counts.deleted += removed?.length ?? 0;
  }
}

/** Every entry directly in one folder, page by page, within the run's budget. */
async function listAll(service: SupabaseClient, prefix: string, budget: Budget): Promise<{ entries: Entry[]; complete: boolean } | null> {
  const entries: Entry[] = [];
  for (let offset = 0; ; offset += PAGE) {
    if (budget.exhausted) return { entries, complete: false };
    budget.lists++;
    const { data, error } = await service.storage.from(PRIVATE_UPLOADS_BUCKET)
      .list(prefix, { limit: PAGE, offset, sortBy: { column: 'name', order: 'asc' } });
    if (error || !data) return null;
    entries.push(...(data as Entry[]));
    if (data.length < PAGE) return { entries, complete: true };
  }
}

function failed(counts: SweepCounts, businessId: string, op: string, error?: unknown): void {
  counts.failed++;
  reportFailure(error ?? new Error(`${op} failed`), { area: 'cron', op, job: JOB, businessId, level: 'warning' });
}
