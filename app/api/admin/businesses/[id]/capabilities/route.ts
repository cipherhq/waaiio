import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { ALL_CAPABILITY_IDS } from '@/lib/capabilities/types';
import { verifyRolloutEnabled } from '@/lib/genuine/service';

const VALID_CAP_IDS = new Set<string>(ALL_CAPABILITY_IDS);

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;

  const admin = await requirePlatformAdmin(request, { requiredRole: 'admin' });
  if (!admin) return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });

  // Use service client — Admin auth is via Bearer token, not Dashboard cookies
  const supabase = createServiceClient();

  const { data: biz, error: businessError } = await supabase
    .from('businesses')
    .select('subscription_tier')
    .eq('id', id)
    .maybeSingle();

  if (businessError) return NextResponse.json({ error: 'Could not load capabilities. Please retry.' }, { status: 500 });
  if (!biz) return NextResponse.json({ error: 'Business not found' }, { status: 404 });

  const { data: capRows, error: capabilitiesError } = await supabase
    .from('business_capabilities')
    .select('capability')
    .eq('business_id', id)
    .eq('is_enabled', true);

  if (capabilitiesError) return NextResponse.json({ error: 'Could not load capabilities. Please retry.' }, { status: 500 });

  const { data: overrideRows, error: overridesError } = await supabase
    .from('capability_overrides')
    .select('capability')
    .eq('business_id', id);

  if (overridesError) return NextResponse.json({ error: 'Could not load capabilities. Please retry.' }, { status: 500 });

  return NextResponse.json({
    tier: biz.subscription_tier,
    capabilities: (capRows || []).map(r => r.capability),
    overrides: (overrideRows || []).map(r => r.capability),
  });
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;

  const admin = await requirePlatformAdmin(request, { requiredRole: 'admin' });
  if (!admin) return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });

  let body: { capability?: string; action?: string; reason?: string; brandVerificationConfirmed?: boolean; confirmedBusinessId?: string };
  try { body = await request.json(); } catch {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
  }

  const { capability, action, reason } = body;

  if (!capability || !VALID_CAP_IDS.has(capability)) {
    return NextResponse.json({ error: 'Invalid capability' }, { status: 400 });
  }
  if (action !== 'grant' && action !== 'revoke') {
    return NextResponse.json({ error: 'Action must be grant or revoke' }, { status: 400 });
  }

  if (capability === 'genuine_check') {
    if (typeof reason !== 'string' || !reason.trim()) return NextResponse.json({ error: 'A reason is required for Waaiio Verify.' }, { status: 400 });
    if (action === 'grant' && (body.brandVerificationConfirmed !== true || body.confirmedBusinessId !== id)) {
      return NextResponse.json({ error: 'Confirm the business and its brand rights before enabling Waaiio Verify.' }, { status: 400 });
    }
  }

  // Verify business exists — use service client (Admin auth is Bearer, not cookie)
  const supabase = createServiceClient();
  const { data: biz } = await supabase
    .from('businesses')
    .select(capability === 'genuine_check' ? 'id, category' : 'id')
    .eq('id', id)
    .single();

  if (!biz) return NextResponse.json({ error: 'Business not found' }, { status: 404 });

  if (capability === 'genuine_check' && action === 'grant') {
    // Q23: inspect every applicable VERIFY keyword store, including global and
    // category bot keywords. A failed read cannot be treated as no conflict.
    const business = biz as unknown as { id: string; category: string | null };
    const lookup = [
      ['promo_campaigns', supabase.from('promo_campaigns').select('id').eq('business_id', id).ilike('keyword', 'VERIFY').limit(1)],
      ['keyword_campaigns', supabase.from('keyword_campaigns').select('id').eq('business_id', id).ilike('keyword', 'VERIFY').limit(1)],
      ['custom_flows', supabase.from('custom_flows').select('id').eq('business_id', id).ilike('entry_keyword', 'VERIFY').limit(1)],
      ['bot_keywords', supabase.from('bot_keywords').select('id').eq('scope', 'system').ilike('keyword', 'VERIFY').limit(1)],
      ['bot_keywords', supabase.from('bot_keywords').select('id').eq('scope', 'business').eq('business_id', id).ilike('keyword', 'VERIFY').limit(1)],
      ...(business.category ? [['bot_keywords', supabase.from('bot_keywords').select('id').eq('scope', 'category').eq('category', business.category).ilike('keyword', 'VERIFY').limit(1)] as const] : []),
    ] as const;
    const checks = await Promise.all(lookup.map(async ([store, query]) => ({ store, ...(await query) })));
    if (checks.some(check => check.error)) return NextResponse.json({ error: 'Could not check existing VERIFY keywords. Please retry.' }, { status: 503 });
    const conflicts = [...new Set(checks.filter(check => check.data?.length).map(check => check.store))];
    if (conflicts.length) return NextResponse.json({ error: 'An existing VERIFY keyword must be resolved before activation.', code: 'verify_keyword_conflict', stores: conflicts }, { status: 409 });

    // The release-controlled environment and database authority must both be
    // enabled when admitting a new grant. Owner decision 2026-12-18: an admitted
    // contract grant may finish across a global pause, remaining inactive until
    // rollout resumes. M649/M653 independently fence feature usage and M652
    // enforces keyword exclusion transactionally on the grant.
    if (!verifyRolloutEnabled()) {
      return NextResponse.json({ error: 'Waaiio Verify activation is not available yet.', code: 'verify_activation_pending' }, { status: 409 });
    }
    const { data: ready, error: readinessError } = await supabase.rpc('svc_genuine_bot_ready_653');
    if (readinessError) {
      return NextResponse.json({ error: 'Could not check Waaiio Verify activation readiness. Please retry.' }, { status: 503 });
    }
    if (ready !== true) {
      return NextResponse.json({ error: 'Waaiio Verify activation is not available yet.', code: 'verify_activation_pending' }, { status: 409 });
    }
  }

  // Execute atomic RPC via service client
  const service = createServiceClient();
  const rpcName = action === 'grant' ? 'admin_grant_capability' : 'admin_revoke_capability';
  const { data: result, error: rpcError } = await service.rpc(rpcName, {
    p_business_id: id,
    p_capability: capability,
    p_granted_by: admin.id,
    p_reason: capability === 'genuine_check' ? reason!.trim() : reason || null,
  });

  if (rpcError) {
    if (capability === 'genuine_check' && action === 'grant' && rpcError.code === '23514' && rpcError.message === 'verify_keyword_conflict') {
      return NextResponse.json({ error: 'An existing VERIFY keyword must be resolved before activation.', code: 'verify_keyword_conflict' }, { status: 409 });
    }
    return NextResponse.json(
      { error: 'Operation failed. Please try again.' },
      { status: 500 },
    );
  }

  return NextResponse.json(result || { success: true });
}
