/**
 * Rider dispatch step 1 (S11, coordinator decision 2026-12-08): is the platform switch on? Public and read-only,
 * one boolean, so the pricing, account and dashboard pages can hide the `delivery` capability, the riders page,
 * the order-panel block, the Team switch and /handover while it is off. Browsers cannot read this setting
 * (platform_settings RLS), so it is read here. Any failure answers false.
 */
import { NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { riderDispatchOn } from '@/lib/rider-dispatch/server';

export async function GET() {
  let enabled = false;
  try { enabled = await riderDispatchOn(createServiceClient()); } catch { enabled = false; }
  return NextResponse.json({ enabled }, { headers: { 'Cache-Control': 'public, max-age=60' } });
}
