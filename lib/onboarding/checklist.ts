/** #1193 F24/F25: dashboard checklist items the merchant can skip (server-stored, Q9b = A). */
export const CHECKLIST_SKIPPABLE = ['alerts', 'address', 'plan', 'features', 'greeting'] as const;
export type ChecklistSkippable = typeof CHECKLIST_SKIPPABLE[number];

export interface OnboardingChecklistState {
  skipped?: Partial<Record<ChecklistSkippable, string>>;
  alerts_email_only?: string;
}

/** Reads businesses.metadata.onboarding_checklist defensively. */
export function readChecklistState(metadata: unknown): OnboardingChecklistState {
  const m = metadata && typeof metadata === 'object' ? (metadata as Record<string, unknown>).onboarding_checklist : null;
  return m && typeof m === 'object' ? (m as OnboardingChecklistState) : {};
}
