import { NextResponse } from 'next/server';
import { OWN_NUMBER_ROUTE_REMOVED } from '@/lib/channels/own-number-connect';

/** POST /api/whatsapp/add-number: removed (typed-number set-up). add-number/finish is separate and stays. */
export async function POST() {
  return NextResponse.json(OWN_NUMBER_ROUTE_REMOVED, { status: 410 });
}
