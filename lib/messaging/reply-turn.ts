/**
 * M598 fair-use limit: what the webhook tells the sender about one inbound message (R-C2a),
 * and the customer notice when a shop can't reply (R-D4).
 *
 * - One session read per shop per inbound message (like the M536 daily-limit guard), keyed by the
 *   raw transport phone. It gives `paying` (isPayingSession) and `flowActive` (a transaction in
 *   progress, not menu browsing). A failed read gives false/false: it fails toward counting.
 * - A reply refused with reply_limit_no_credit owes the customer one free notice a day per shop,
 *   claimed in the database and sent after the bot is done (as the daily-limit notice is).
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { MetaCloudSender } from '@/lib/channels/message-sender';
import { getExtendedFlowDefinition } from '@/lib/bot/flows/registry';
import { isPayingSession, PAYMENT_STEP_IDS } from '@/lib/messaging/customer-message-guard';
import type { ReplyTurnFacts, ReplyTurnHooks } from '@/lib/messaging/reply-fair-use';
import { logger } from '@/lib/logger';

/** Flows that are a transaction: order, booking, reservation, ticket, invoice, payment, giving. */
export const TRANSACTION_FLOW_TYPES = [
  'ordering', 'scheduling', 'appointment', 'reservation', 'table_reservation', 'ticketing', 'invoice', 'payment', 'crowdfunding',
] as const;

/** Flows that are not a transaction (menu, queue, feedback, loyalty, chat, polls...). */
export const NON_TRANSACTION_FLOW_TYPES = [
  'capability-selection', 'queue', 'recurring-manage', 'feedback', 'waitlist', 'chat', 'loyalty', 'survey', 'poll', 'rsvp',
] as const;

function stepIds(types: readonly string[]): Set<string> {
  const ids = new Set<string>();
  for (const type of types) for (const step of getExtendedFlowDefinition(type)?.steps ?? []) ids.add(step.id);
  return ids;
}

/**
 * Steps that mean a transaction is in progress: every step of a transaction flow, minus any step id
 * that a non-transaction flow also uses (a shared id cannot prove a transaction, so it counts).
 * Payment steps always count as a transaction.
 */
export function transactionStepIds(): ReadonlySet<string> {
  const other = stepIds(NON_TRANSACTION_FLOW_TYPES);
  const ids = new Set([...stepIds(TRANSACTION_FLOW_TYPES)].filter(id => !other.has(id)));
  for (const id of PAYMENT_STEP_IDS) ids.add(id);
  return ids;
}

let cachedTransactionSteps: ReadonlySet<string> | null = null;

/** The two facts for one session row; no row means neither. */
export function replyTurnFactsFor(step: string | null | undefined, sessionData: Record<string, unknown> | null | undefined, hasSession: boolean): ReplyTurnFacts {
  if (!hasSession) return { paying: false, flowActive: false };
  cachedTransactionSteps ??= transactionStepIds();
  const paying = isPayingSession(step, sessionData);
  return { paying, flowActive: paying || (typeof step === 'string' && cachedTransactionSteps.has(step)) };
}

/** R-D4 (Q6 draft, accepted for now; final words shown at review). */
export function replyLimitNotice(shopName: string): string {
  const name = shopName.trim() || 'This business';
  return `${name} can't reply on WhatsApp right now. Please try again later or contact them directly.`;
}

function digits(phone: string): string {
  return phone.replace(/\D/g, '');
}

export interface ReplyTurnHandle {
  hooks: ReplyTurnHooks;
  /** Businesses that refused a reply to this customer in this turn (each owes at most one notice). */
  refusedBusinesses(): string[];
}

/** Build the per-turn facts for one inbound message from `phone`. */
export function createReplyTurn(db: SupabaseClient, phone: string): ReplyTurnHandle {
  const customerDigits = digits(phone);
  const facts = new Map<string, Promise<ReplyTurnFacts>>();
  const refused = new Set<string>();

  async function read(businessId: string): Promise<ReplyTurnFacts> {
    try {
      const { data, error } = await db
        .from('bot_sessions')
        .select('current_step, session_data')
        .eq('whatsapp_number', phone)
        .eq('business_id', businessId)
        .eq('is_active', true)
        .limit(1)
        .maybeSingle();
      if (error) throw error;
      const row = data as { current_step?: string | null; session_data?: Record<string, unknown> | null } | null;
      return replyTurnFactsFor(row?.current_step, row?.session_data, Boolean(row));
    } catch (err) {
      logger.warn('[REPLY-TURN] session read failed; counting the reply:', (err as Error).message);
      return { paying: false, flowActive: false };
    }
  }

  const isCustomer = (recipientPhone: string) => Boolean(customerDigits) && digits(recipientPhone) === customerDigits;
  return {
    hooks: {
      facts(businessId, recipientPhone) {
        if (!isCustomer(recipientPhone)) return Promise.resolve(null);
        // R-C2a: read once per shop per inbound message and kept for the turn. Known limit (review B P2-6):
        // a reply sent after the session moves into a payment step later in the same turn keeps the first
        // answer. Today advanceToStep saves the new step before sending its prompt, so no path is known.
        let f = facts.get(businessId);
        if (!f) { f = read(businessId); facts.set(businessId, f); }
        return f;
      },
      refused(businessId, recipientPhone) {
        if (isCustomer(recipientPhone)) refused.add(businessId);
      },
    },
    refusedBusinesses: () => [...refused],
  };
}

/**
 * Install the per-turn facts on the sender for one inbound message. `finish` must run in a finally
 * block: it clears the hooks, sends the R-D4 notice (once a day per shop) if a reply was refused,
 * and binds the business again (the notice unbinds it).
 */
export function installReplyTurn(sender: unknown, db: SupabaseClient, phone: string): { finish(rebindBusinessId?: string | null): Promise<void> } {
  if (!(sender instanceof MetaCloudSender)) return { finish: async () => {} };
  const handle = createReplyTurn(db, phone);
  sender.replyTurn = handle.hooks;
  return {
    async finish(rebindBusinessId) {
      sender.replyTurn = undefined;
      const businesses = handle.refusedBusinesses();
      if (businesses.length === 0) return;
      for (const businessId of businesses) await sendReplyLimitNotice(sender, db, businessId, phone);
      const rebind = rebindBusinessId ?? businesses[businesses.length - 1];
      if (rebind) sender.bindBusiness(rebind);
    },
  };
}

/** Claim today's notice for this shop and customer, then send it as a free platform message. */
export async function sendReplyLimitNotice(
  sender: { enterPlatformDiscovery?(): void; sendPlatformText?(msg: { to: string; text: string }): Promise<unknown> },
  db: SupabaseClient,
  businessId: string,
  phone: string,
): Promise<boolean> {
  try {
    const { data: claimed, error } = await db.rpc('svc_claim_reply_limit_notice', { p_business_id: businessId, p_phone: phone });
    if (error) throw error;
    if (claimed !== true) return false;
    const { data: biz } = await db.from('businesses').select('name').eq('id', businessId).maybeSingle();
    sender.enterPlatformDiscovery?.();
    await sender.sendPlatformText?.({ to: phone, text: replyLimitNotice((biz as { name?: string } | null)?.name ?? '') });
    return true;
  } catch (err) {
    logger.warn('[REPLY-TURN] reply-limit notice not sent:', (err as Error).message);
    return false;
  }
}
