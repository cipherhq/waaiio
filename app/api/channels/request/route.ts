import { NextResponse } from 'next/server';
import { OWN_NUMBER_ROUTE_REMOVED } from '@/lib/channels/own-number-connect';

/** POST /api/channels/request: removed (request for a Waaiio-managed number). */
export async function POST() {
  return NextResponse.json(OWN_NUMBER_ROUTE_REMOVED, { status: 410 });
}
