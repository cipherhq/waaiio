'use client';

import { useBusiness } from '@/components/dashboard/DashboardProvider';
import { PageHelp } from '@/components/dashboard/PageHelp';
import { VerifyManager } from '@/components/genuine/VerifyManager';

export default function GenuineCheckPage() {
  const business = useBusiness();
  return (
    <div className="space-y-4">
      <PageHelp
        pageKey="genuine-check"
        title="Waaiio Verify"
        description="Create product lines, generate or upload authenticity codes, and export completed codes for printing. Customers use those codes to check products on WhatsApp. Your team role determines which actions are available."
      />
      <VerifyManager key={business.id} businessId={business.id} teamLink />
    </div>
  );
}
