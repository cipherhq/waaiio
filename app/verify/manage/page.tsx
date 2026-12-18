import { notFound, redirect } from 'next/navigation';
import { cookies } from 'next/headers';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { sessionNeedsTwoStep } from '@/lib/auth/two-step-gate';
import { getVerifyAccess, verifyRolloutEnabled, verifyDurableRolloutEnabled } from '@/lib/genuine/service';
import { TeamVerifyManager } from '@/components/genuine/TeamVerifyManager';

export const dynamic = 'force-dynamic';

export default async function TeamVerifyPage() {
  if (!verifyRolloutEnabled()) notFound();
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect('/login?redirect=/verify/manage');
  if (await sessionNeedsTwoStep(supabase, user)) redirect('/login/two-step?redirect=/verify/manage');
  const cookieStore = await cookies();
  if (cookieStore.has('impersonate_business_id') || cookieStore.has('impersonate_admin_id')) notFound();

  // Only existing verified memberships are candidates. The scoped Verify
  // authority is still required before a shop's name or actions are returned.
  const service = createServiceClient();
  if (!await verifyDurableRolloutEnabled(service).catch(()=>false)) notFound();
  const { data: members, error } = await service.from('business_members')
    .select('business_id').eq('user_id', user.id).eq('status', 'active').in('role', ['admin', 'manager']);
  const ids = error ? [] : [...new Set((members || []).map(member => member.business_id))];
  const shops: { id: string; name: string }[] = [];
  for (const id of ids) {
    try {
      if (!await getVerifyAccess(service, id, user.id)) continue;
      const { data: business } = await service.from('businesses').select('id,name').eq('id', id).maybeSingle();
      if (business) shops.push(business);
    } catch { /* Fail closed for this resource. */ }
  }
  return <main className="mx-auto max-w-6xl p-4 sm:p-6"><TeamVerifyManager shops={shops} /></main>;
}
