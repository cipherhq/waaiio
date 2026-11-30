import { NextResponse } from 'next/server';
import { OWN_NUMBER_ROUTE_REMOVED } from '@/lib/channels/own-number-connect';

/** POST /api/whatsapp/embedded-signup: removed. The Facebook flow uses /api/auth/facebook/discover and /callback. */
export async function POST() {
  return NextResponse.json(OWN_NUMBER_ROUTE_REMOVED, { status: 410 });
}
