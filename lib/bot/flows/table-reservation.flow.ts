import type { FlowDefinition, FlowStepConfig, FlowContext, PromptMessage, ValidationResult } from './types';
import { formatCurrency, getLocale, type CountryCode } from '@/lib/constants';
import { buildListItem } from '../utils/truncate';
import { logger } from '@/lib/logger';

/** Photos of a table or section, at most 3 (Owner decisions 2026-11-05, #892; DB check M516). */
const MAX_SEATING_PHOTOS = 3;

/**
 * Photos of the seat the customer picked, sent once per seat per conversation.
 * Called by the shared scheduling date and time steps; does nothing for other
 * bookings. A failed lookup returns no photos and leaves the seat unmarked, so
 * the booking step still works.
 */
export async function seatingGalleryMessages(ctx: FlowContext): Promise<PromptMessage[]> {
  const d = ctx.session.session_data;
  const seatId = d.seating_resource_id as string | undefined;
  if (d._is_table_reservation !== true || !seatId || !ctx.business) return [];

  const sentIds = Array.isArray(d._seating_gallery_sent_ids) ? (d._seating_gallery_sent_ids as string[]) : [];
  if (sentIds.includes(seatId)) return [];

  let galleryUrls: unknown[] = [];
  try {
    const { data, error } = await ctx.supabase
      .from('seating_resources')
      .select('gallery_urls')
      .eq('id', seatId)
      .eq('business_id', ctx.business.id)
      .maybeSingle();
    if (error) throw error;
    galleryUrls = Array.isArray(data?.gallery_urls) ? data.gallery_urls : [];
  } catch (err) {
    logger.warn('[TABLE] Seating photo lookup failed, continuing without photos:', err);
    return [];
  }

  d._seating_gallery_sent_ids = [...sentIds, seatId];

  const photos = [...new Set(galleryUrls.filter((u): u is string => typeof u === 'string' && u.length > 0))]
    .slice(0, MAX_SEATING_PHOTOS);
  const seatName = d.seating_resource_name as string | undefined;
  return photos.map((url, i) => ({ type: 'image' as const, imageUrl: url, caption: i === 0 ? seatName : undefined }));
}

/**
 * Table Reservation flow: seating-based bookings for restaurants/lounges.
 *
 * Only the resource selection step is unique — it queries the `seating_resources`
 * table instead of `services` or `appointments`.
 * After selection, it routes into the scheduling flow's shared steps
 * (select_date, select_time, select_quantity, collect_name, confirm_booking)
 * via cross-flow lookup.
 *
 * The `_is_table_reservation` flag tells the confirm_booking step to call
 * `book_table_atomic` instead of `book_slot_atomic`.
 */

/** Columns the table steps read; minimum spend, pay mode and packages are M557. */
const SEATING_SELECT = 'id, name, resource_type, capacity, min_party_size, section, deposit_amount, reservation_duration_minutes, description, available_days, available_from, available_to, minimum_spend, payment_mode, packages';

/** A bottle package on a table (M557): whole amounts, like the deposit. */
export interface TablePackage {
  id: string;
  name: string;
  includes: string;
  price: number;
}

interface SeatingResource {
  id: string;
  name: string;
  resource_type: string;
  capacity: number;
  min_party_size: number;
  section: string | null;
  deposit_amount: number;
  reservation_duration_minutes: number;
  description: string | null;
  available_days: string[] | null;
  available_from: string | null;
  available_to: string | null;
  minimum_spend: number | null;
  payment_mode: 'deposit' | 'full';
  packages: TablePackage[];
}

/** Build validate() return data for a seating resource */
function buildSelectionData(r: SeatingResource): Record<string, unknown> {
  return {
    seating_resource_id: r.id,
    seating_resource_name: r.name,
    _seating_capacity: r.capacity,
    _seating_min_party: r.min_party_size,
    _seating_deposit: r.deposit_amount,
    _seating_duration: r.reservation_duration_minutes,
    _seating_available_days: r.available_days,
    _seating_available_from: r.available_from,
    _seating_available_to: r.available_to,
    _service_available_days: r.available_days,
    _service_available_from: r.available_from,
    _service_available_to: r.available_to,
    service_deposit: r.deposit_amount,
    service_duration: r.reservation_duration_minutes,
    service_price: r.deposit_amount,
    _service_price_is_variable: true,
    _service_max_capacity: 1, // One reservation per table at a time (capacity is for party size)
    _is_table_reservation: true,
    // M557: the offer as shown; book_table_atomic re-checks it when booking.
    _seating_minimum_spend: r.minimum_spend ?? null,
    _seating_payment_mode: r.payment_mode === 'full' ? 'full' : 'deposit',
    _seating_packages: Array.isArray(r.packages) ? r.packages : [],
    _seating_package_id: null,
  };
}

/** Set session data for a selected seating resource — shared by skipIf */
function setSeatingSessionData(ctx: FlowContext, r: SeatingResource) {
  ctx.session.session_data.seating_resource_id = r.id;
  ctx.session.session_data.seating_resource_name = r.name;
  ctx.session.session_data._seating_capacity = r.capacity;
  ctx.session.session_data._seating_min_party = r.min_party_size;
  ctx.session.session_data._seating_deposit = r.deposit_amount;
  ctx.session.session_data._seating_duration = r.reservation_duration_minutes;
  ctx.session.session_data._seating_available_days = r.available_days;
  ctx.session.session_data._seating_available_from = r.available_from;
  ctx.session.session_data._seating_available_to = r.available_to;
  // Bridge to scheduling's time-slot filter fields
  ctx.session.session_data._service_available_days = r.available_days;
  ctx.session.session_data._service_available_from = r.available_from;
  ctx.session.session_data._service_available_to = r.available_to;
  ctx.session.session_data.service_deposit = r.deposit_amount;
  ctx.session.session_data.service_duration = r.reservation_duration_minutes;
  ctx.session.session_data.service_price = r.deposit_amount;
  ctx.session.session_data._service_price_is_variable = true;
  ctx.session.session_data._service_max_capacity = 1; // One reservation per table at a time
  ctx.session.session_data._is_table_reservation = true;
  ctx.session.session_data._seating_minimum_spend = r.minimum_spend ?? null;
  ctx.session.session_data._seating_payment_mode = r.payment_mode === 'full' ? 'full' : 'deposit';
  ctx.session.session_data._seating_packages = Array.isArray(r.packages) ? r.packages : [];
  ctx.session.session_data._seating_package_id = null;
}

const selectTableStep: FlowStepConfig = {
  id: 'select_table',

  async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
    if (!ctx.business) return [{ type: 'text', text: '⚠️ Something went wrong on our end.\n👉 Send *Hi* to start over.' }];

    const { data: resources } = await ctx.supabase
      .from('seating_resources')
      .select(SEATING_SELECT)
      .eq('business_id', ctx.business.id)
      .eq('is_active', true)
      .order('sort_order');

    if (!resources || resources.length === 0) {
      return [{
        type: 'buttons',
        body: 'No tables or seating areas are available for reservation right now.',
        buttons: [
          { id: 'recovery_other_options', title: 'Other Options' },
          { id: 'recovery_exit', title: 'Exit' },
        ],
      }];
    }

    const cc = (ctx.business.country_code || 'NG') as CountryCode;

    // Group by section if sections exist
    const hasSections = resources.some((r: SeatingResource) => r.section);

    const items = (resources as SeatingResource[]).map(r => {
      const capacityLabel = r.min_party_size === r.capacity
        ? `${r.capacity} guests`
        : `${r.min_party_size}-${r.capacity} guests`;
      const depositLabel = r.deposit_amount > 0
        ? `Deposit: ${formatCurrency(r.deposit_amount, cc)}`
        : '';
      const sectionLabel = hasSections && r.section ? `${r.section} · ` : '';
      const minimumSpendLabel = r.minimum_spend ? `${formatCurrency(r.minimum_spend, cc)} minimum spend` : '';
      const desc = [sectionLabel + capacityLabel, minimumSpendLabel, depositLabel].filter(Boolean).join(' · ');

      const name = r.name || 'Table';
      if (name.length <= 24) {
        return { title: name, description: desc.slice(0, 72), postbackText: r.id };
      }
      return { title: name.slice(0, 23) + '\u2026', description: [name, desc].join(' \u00b7 ').slice(0, 72), postbackText: r.id };
    });

    return [{
      type: 'list',
      title: 'Reserve a Table',
      body: `Where would you like to sit at ${ctx.business.name}?`,
      buttonLabel: 'View Options',
      items,
    }];
  },

  async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
    // Recovery buttons from no-resources prompt
    if (input === 'recovery_other_options') {
      return { valid: true, data: { _recovery_action: 'other_options' } };
    }
    if (input === 'recovery_exit') {
      return { valid: true, data: { _action: 'cancel' } };
    }

    const selectFields = SEATING_SELECT;

    // Try exact ID match first
    const { data: resource } = await ctx.supabase
      .from('seating_resources')
      .select(selectFields)
      .eq('id', input)
      .eq('business_id', ctx.business!.id)
      .eq('is_active', true)
      .maybeSingle();

    if (resource) {
      return { valid: true, data: buildSelectionData(resource as SeatingResource) };
    }

    // Fuzzy match by name
    const { data: all } = await ctx.supabase
      .from('seating_resources')
      .select(selectFields)
      .eq('business_id', ctx.business!.id)
      .eq('is_active', true);

    if (all) {
      const lower = input.toLowerCase();
      const match = (all as SeatingResource[]).find(r => r.name.toLowerCase().includes(lower));
      if (match) {
        return { valid: true, data: buildSelectionData(match) };
      }
    }

    return { valid: false, errorMessage: 'That option is not available. Tap one of the choices above.' };
  },

  async next(ctx: FlowContext) {
    if (ctx.session.session_data._recovery_action === 'other_options') {
      delete ctx.session.session_data._recovery_action;
      return 'select_capability';
    }
    if (ctx.session.session_data._action === 'cancel') {
      return null;
    }
    // Route into the scheduling flow's shared date/time/quantity steps
    return 'select_date';
  },

  async skipIf(ctx: FlowContext) {
    if (!ctx.business) return false;

    // Auto-select if only one active resource (runs BEFORE prompt)
    const { data: resources } = await ctx.supabase
      .from('seating_resources')
      .select(SEATING_SELECT)
      .eq('business_id', ctx.business.id)
      .eq('is_active', true)
      .order('sort_order');

    if (resources && resources.length === 1) {
      const r = resources[0] as SeatingResource;
      setSeatingSessionData(ctx, r);
      return true;
    }

    return false;
  },
};

export const tableReservationFlow: FlowDefinition = {
  type: 'table_reservation',
  steps: [selectTableStep],
};
