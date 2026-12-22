import { NextResponse, type NextRequest } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { checkTierLimit } from '@/lib/tier-limits';

const CREATE_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function keyedCreationResult(data: unknown, businessId: string, key: string, lookup = false): NextResponse | null {
  if (!data || typeof data !== 'object') return null;
  const result = data as { outcome?: string; request_id?: string; invoice?: Record<string, unknown>; replayed?: boolean };
  if (result.request_id !== key.toLowerCase()) return null;
  if (result.outcome === 'created') {
    const invoice = result.invoice;
    if (!invoice || typeof invoice.id !== 'string' || !CREATE_KEY.test(invoice.id) || invoice.business_id !== businessId
      || typeof invoice.reference_code !== 'string' || !invoice.reference_code || typeof result.replayed !== 'boolean'
      || (lookup && !result.replayed)) return null;
    const visible = lookup ? { id: invoice.id, business_id: invoice.business_id, reference_code: invoice.reference_code, status: invoice.status } : invoice;
    return NextResponse.json({ ...visible, creation_request_id: key, creation_outcome: 'created', replayed: result.replayed },
      { status: lookup || result.replayed ? 200 : 201, headers: { 'Cache-Control': 'no-store' } });
  }
  if (result.outcome === 'validation_rejected') return NextResponse.json({ creation_request_id: key, creation_outcome: 'validation_rejected',
    error: 'Invoice details are invalid. Check line prices, tax settings and discounts before creating a corrected invoice.' }, { status: lookup ? 200 : 400, headers: { 'Cache-Control': 'no-store' } });
  if (result.outcome === 'conflict' || result.outcome === 'missing') return NextResponse.json({ creation_request_id: key, creation_outcome: result.outcome,
    error: 'This invoice creation request cannot be repeated with these details. Check your invoices before starting a separate invoice.' }, { status: 409, headers: { 'Cache-Control': 'no-store' } });
  if (result.outcome === 'unresolved' && lookup) return NextResponse.json({ creation_request_id: key, creation_outcome: 'unresolved' }, { headers: { 'Cache-Control': 'no-store' } });
  return null;
}

const creationUnconfirmed = () => NextResponse.json({ error: 'Invoice creation could not be confirmed. Retry the same request or check your invoices.' }, { status: 503 });

export async function GET(request: NextRequest) {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const { searchParams } = new URL(request.url);
    const businessId = searchParams.get('business_id');
    const status = searchParams.get('status');
    const page = parseInt(searchParams.get('page') || '1');
    const limit = Math.min(parseInt(searchParams.get('limit') || '50') || 50, 200);

    if (!businessId) {
      return NextResponse.json({ error: 'business_id required' }, { status: 400 });
    }

    const { data: business } = await supabase.from('businesses').select('id').eq('id', businessId).eq('owner_id', user.id).maybeSingle();
    if (!business) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });

    const creationKey = searchParams.get('creation_request_id');
    if (creationKey !== null) {
      if (!CREATE_KEY.test(creationKey)) return NextResponse.json({ error: 'Invalid invoice creation request' }, { status: 400 });
      const { data, error } = await supabase.rpc('save_invoice_draft_once_676', {
        p_business_id: businessId, p_request_id: creationKey, p_body: null, p_replay_only: true,
      });
      return error ? creationUnconfirmed() : keyedCreationResult(data, businessId, creationKey, true) ?? creationUnconfirmed();
    }

    let query = supabase
      .from('invoices')
      .select('*, invoice_items(*)', { count: 'exact' })
      .eq('business_id', businessId)
      .order('created_at', { ascending: false })
      .range((page - 1) * limit, page * limit - 1);

    if (status && status !== 'all') {
      query = query.eq('status', status);
    }

    const { data, count, error } = await query;

    if (error) {
      return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
    }

    return NextResponse.json({ invoices: data || [], total: count || 0 });
  } catch {
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const body = await request.json();
    const {
      business_id, customer_name, customer_phone, customer_email, customer_address,
      customer_profile_id, items, tax_rate, discount_type, discount_value,
      due_date, notes, terms, currency, issue_date,
      is_recurring, recurring_frequency, recurring_next_date, recurring_end_date,
    } = body;

    const creationKey = request.headers.get('Idempotency-Key');
    if (creationKey !== null && !CREATE_KEY.test(creationKey)) {
      return NextResponse.json({ error: 'Invalid invoice creation request' }, { status: 400 });
    }
    if (!business_id || (creationKey === null && (!customer_name || !items?.length))) {
      return NextResponse.json({ error: 'business_id, customer_name, and items are required' }, { status: 400 });
    }

    const { data: ownedBusiness } = await supabase.from('businesses').select('id, subscription_tier').eq('id', business_id).eq('owner_id', user.id).maybeSingle();
    if (!ownedBusiness) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });

    // ── Tier limit check for invoices ──
    const tierResult = await checkTierLimit(
      supabase,
      business_id,
      'invoices',
      ownedBusiness.subscription_tier || 'free',
    );
    if (creationKey !== null) {
      const { data, error } = await supabase.rpc('save_invoice_draft_once_676', {
        p_business_id: business_id, p_request_id: creationKey, p_body: body, p_replay_only: !tierResult.allowed,
      });
      if (error || (!tierResult.allowed && data?.outcome === 'created' && data.replayed !== true)) return creationUnconfirmed();
      const result = keyedCreationResult(data, business_id, creationKey);
      if (result) return result;
      if (tierResult.allowed || data?.outcome !== 'unresolved' || data?.request_id !== creationKey.toLowerCase()) return creationUnconfirmed();
      // An uncommitted or delayed original request can still arrive. This is
      // only the existing quota denial, not a definitive creation refusal.
    }
    if (!tierResult.allowed) {
      return NextResponse.json(
        { error: `You've reached your monthly invoice limit (${tierResult.limit}). Upgrade your plan to create more invoices.` },
        { status: 429 },
      );
    }

    const { data: invoice, error } = await supabase.rpc('save_invoice_tax_980', {
      p_business_id: business_id, p_invoice_id: null, p_body: body,
    });
    if (error || !invoice) {
      return NextResponse.json({ error: 'Unable to save invoice. Check line prices, tax settings and discounts.' }, { status: 400 });
    }
    return NextResponse.json(invoice, { status: 201 });
  } catch {
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
