/**
 * Agent pay admin (#1614 F14) — the step-up parameters for each agent write.
 *
 * The admin app sends these to /api/admin/step-up/prepare, and the M715 database functions hash the same
 * object (sorted-key JSON, stableStringify) when they consume the step-up. One builder for both sides keeps
 * the two in step: change a field here and the database function's canonical JSON must change with it.
 */
export const agentStepUpParams = {
  create: (code: string, displayName: string, countryCode: string) =>
    ({ action: 'create', code, country_code: countryCode, display_name: displayName }),
  update: (displayName: string, active: boolean, reason: string) =>
    ({ action: 'update', active, display_name: displayName, reason }),
  link: (agentId: string | null, reason: string) => ({ action: 'link', agent_id: agentId, reason }),
  generate: (currency: string) => ({ currency }),
  markPaid: (transferReference: string) => ({ transfer_reference: transferReference }),
};
