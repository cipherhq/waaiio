import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest } from '@/lib/api-auth';
import { EnrollmentError, failure, mutationBody, uuid } from '@/lib/merchant-notifications/enrollment';
import { CHECKLIST_SKIPPABLE, type ChecklistSkippable } from '@/lib/onboarding/checklist';

/**
 * #1193 F24 / F25 (Q9b = A): the dashboard checklist's per-item Skip and the alerts "Email only"
 * choice, stored on the server in businesses.metadata.onboarding_checklist so they hold on every
 * device. Owner only (ownership checked). Writes merge into metadata; nothing else changes.
 */

export async function POST(request: NextRequest) {
  try {
    const body = await mutationBody(request);
    uuid(body.business_id);
    const auth = await authenticateRequest(request, { requireBusinessOwnership: true, businessIdKey: 'business_id', body });
    if (auth instanceof NextResponse) return auth;
    const item = body.item as ChecklistSkippable;
    if (!CHECKLIST_SKIPPABLE.includes(item)) throw new EnrollmentError('Unknown checklist item.');
    if (body.action !== 'skip' && !(body.action === 'email_only' && item === 'alerts')) throw new EnrollmentError('Unknown action.');

    const { data: business, error } = await auth.service.from('businesses').select('metadata').eq('id', auth.businessId!).maybeSingle();
    if (error) throw error;
    if (!business) throw new EnrollmentError('Business not found.', 404);
    const metadata = (business.metadata && typeof business.metadata === 'object' ? business.metadata : {}) as Record<string, unknown>;
    const current = (metadata.onboarding_checklist && typeof metadata.onboarding_checklist === 'object' ? metadata.onboarding_checklist : {}) as Record<string, unknown>;
    const now = new Date().toISOString();
    const next = body.action === 'email_only'
      ? { ...current, alerts_email_only: now }
      : { ...current, skipped: { ...(current.skipped && typeof current.skipped === 'object' ? current.skipped as Record<string, unknown> : {}), [item]: now } };
    const { error: updateError } = await auth.service.from('businesses')
      .update({ metadata: { ...metadata, onboarding_checklist: next } }).eq('id', auth.businessId!);
    if (updateError) throw updateError;
    return NextResponse.json({ saved: true, onboarding_checklist: next });
  } catch (error) { return failure(error); }
}
