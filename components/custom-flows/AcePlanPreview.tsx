'use client';
import type { AceFlowPlan, AcePlanSection } from '@/lib/custom-flow-builder/ace-plan';
import { AceSuggestedNote } from '@/components/ace/DraftWithAce';

/** Read-only view of Ace's Custom Flow plan before anything is made (#1641 F13). */
const HANDOFF_LABEL: Record<string, string> = { ticketing: 'Tickets', giving: 'Giving', payment: 'Payment', chat: 'Chat' };

export function acePlanLine(section: AcePlanSection): string {
  switch (section.kind) {
    case 'list': return `List people search: ${section.label}. Columns: ${section.columns.map(c => c.label).join(', ')}. It starts empty; you fill it in.`;
    case 'message': return `Message: ${section.label}`;
    case 'ask': return `Question: ${section.label}`;
    case 'handoff': return `Hands over to ${HANDOFF_LABEL[section.capability]}: ${section.label}`;
  }
}

export function AcePlanPreview({ plan }: { plan: AceFlowPlan }) {
  return <section aria-labelledby="ace-plan-heading" className="space-y-3">
    <h2 id="ace-plan-heading" className="text-lg font-semibold text-gray-900 dark:text-gray-100">Here&apos;s Ace&apos;s plan for your flow</h2>
    <AceSuggestedNote />
    <p className="text-sm text-gray-800 dark:text-gray-200">Main menu: &ldquo;{plan.menu_text}&rdquo;</p>
    <ol className="list-decimal space-y-1 pl-5 text-sm text-gray-800 dark:text-gray-200">
      {plan.sections.map(section => <li key={section.label}>{acePlanLine(section)}</li>)}
    </ol>
  </section>;
}
