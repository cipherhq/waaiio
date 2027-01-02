import type { SupabaseClient } from '@supabase/supabase-js';

/** One FAQ as the public shop and booking pages show it: the question and the answer only (#1723 S2). */
export interface PublicFaq {
  question: string;
  answer: string;
}

/** Safety cap on how many FAQs one page reads (#1723 S2). */
export const PUBLIC_FAQ_LIMIT = 100;

/**
 * Active FAQs of one business for its public web pages (#1723 F4, F5, S2).
 * Server-only: called with the service client by /s/<slug> and /b/<slug> after their own
 * eligibility checks. Selects only question and answer, in the merchant's order
 * (sort_order, then created_at). Any failure gives an empty list, so the page renders
 * exactly as it would without FAQs.
 */
export async function loadPublicFaqs(service: SupabaseClient, businessId: string): Promise<PublicFaq[]> {
  try {
    const { data, error } = await service
      .from('business_faq')
      .select('question, answer')
      .eq('business_id', businessId)
      .eq('is_active', true)
      .order('sort_order', { ascending: true })
      .order('created_at', { ascending: true })
      .limit(PUBLIC_FAQ_LIMIT);
    if (error || !Array.isArray(data)) return [];
    return data
      .filter((row): row is PublicFaq => typeof row?.question === 'string' && typeof row?.answer === 'string')
      .map(row => ({ question: row.question, answer: row.answer }));
  } catch {
    return [];
  }
}
