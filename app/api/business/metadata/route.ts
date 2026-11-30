import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest } from '@/lib/api-auth';
import { EnrollmentError, mutationBody, uuid } from '@/lib/merchant-notifications/enrollment';
import { mergeBusinessMetadata, OWNER_EDITABLE_METADATA_KEYS } from '@/lib/business-metadata/merge';
import { getRateLimitKey, rateLimitResponseAsync } from '@/lib/rate-limit';
import { logger } from '@/lib/logger';

/**
 * Saves the owner's dashboard settings that live in businesses.metadata.
 * Owner only (ownership checked). Only the listed keys are changed; every other
 * key, including ones written by another tab, device or server job after the
 * page loaded, is kept.
 *
 * Body: { business_id, set?: { key: value }, unset?: [key] }
 */

const EDITABLE = new Set<string>(OWNER_EDITABLE_METADATA_KEYS);
const MAX_PATCH_CHARS = 200_000;

export async function POST(request: NextRequest) {
  try {
    const rateLimit = await rateLimitResponseAsync(getRateLimitKey(request, 'business-metadata'), 60, 60_000);
    if (rateLimit) return rateLimit;

    const body = await mutationBody(request);
    uuid(body.business_id);
    const auth = await authenticateRequest(request, { requireBusinessOwnership: true, businessIdKey: 'business_id', body });
    if (auth instanceof NextResponse) return auth;

    const set = body.set === undefined ? {} : body.set;
    const unset = body.unset === undefined ? [] : body.unset;
    if (!set || typeof set !== 'object' || Array.isArray(set)) throw new EnrollmentError('Invalid request.');
    if (!Array.isArray(unset) || unset.some(k => typeof k !== 'string')) throw new EnrollmentError('Invalid request.');
    const setKeys = Object.keys(set);
    if (setKeys.length + unset.length === 0) throw new EnrollmentError('Invalid request.');
    if ([...setKeys, ...unset].some(k => !EDITABLE.has(k))) throw new EnrollmentError('Unknown setting.');
    if (unset.some(k => setKeys.includes(k))) throw new EnrollmentError('Invalid request.');
    if (JSON.stringify(set).length > MAX_PATCH_CHARS) throw new EnrollmentError('Settings are too large.', 413);

    const metadata = await mergeBusinessMetadata(auth.service, auth.businessId!, { set: set as Record<string, unknown>, unset: unset as string[] });
    if (!metadata) throw new EnrollmentError('Business not found.', 404);
    return NextResponse.json({ saved: true });
  } catch (error) {
    if (error instanceof EnrollmentError) return NextResponse.json({ error: error.message }, { status: error.status });
    logger.error('[BUSINESS-METADATA] save failed', { message: error instanceof Error ? error.message : String(error) });
    return NextResponse.json({ error: 'Could not save. Please try again.' }, { status: 503 });
  }
}
