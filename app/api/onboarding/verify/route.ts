import { NextResponse, type NextRequest } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { runOnboardingVerify } from '@/lib/onboarding/verify-subscription';

// Browser callback after checkout (and the free plan). The verification and activation authority
// lives in lib/onboarding/verify-subscription.ts, shared with the Paystack charge.success webhook so
// a first paid charge activates even when the payer never returns to a signed-in page.
export async function POST(request: NextRequest) {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();

    if (!user) {
      return NextResponse.json({ message: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json();
    return await runOnboardingVerify({ userId: user.id, ownerClient: supabase }, body);
  } catch (error) {
    return NextResponse.json(
      { message: 'Something went wrong' },
      { status: 500 },
    );
  }
}
