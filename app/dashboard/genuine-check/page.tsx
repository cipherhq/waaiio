'use client';

import { useBusiness } from '@/components/dashboard/DashboardProvider';
import { VerifyManager } from '@/components/genuine/VerifyManager';

export default function GenuineCheckPage() {
  const business = useBusiness();
  return <VerifyManager key={business.id} businessId={business.id} teamLink />;
}
