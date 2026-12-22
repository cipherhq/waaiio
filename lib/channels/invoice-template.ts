import type { SupabaseClient } from '@supabase/supabase-js';
import { requireCapability } from '@/lib/capabilities/api-guard';
import { businessChatWindowState } from '@/lib/forms/form-send';
import { STAGING_APP_PROJECT_ID, STAGING_SUPABASE_URL } from '@/lib/staging-test-mode';
import { isStagingWhatsAppRouting } from '@/lib/channels/staging-whatsapp-routing';
import { canonicalPublicOrigin } from '@/lib/url';
import { stableJson } from '@/lib/whatsapp-forms/publication';
import { readBinding, sameBinding, type Binding } from './template-sender-binding';
import { matchesTemplateDefinition, readCompleteTemplateInventory } from './template-inventory';
import { WAAIIO_TEMPLATES } from './provision-templates';
import { SHARED_APPROVED_TEMPLATE_REFERENCE } from './shared-approved-template-reference';
import { isAcceptedWhatsAppSend } from './single-attempt-send';
import { MetaApiError } from './meta-api-error';
import { GateBlockError } from './attempt-recording';
import type { MessageSender } from './message-sender';

const NAME = 'invoice_payment_request';
const STAGE_NAME = 'invoice_payment_request_staging_v1';
const LANGUAGE = 'en_US';
const TOKEN = /^[A-Za-z0-9]{48}$/;
const SENDABLE = new Set(['draft', 'sent', 'viewed', 'overdue']);
const PROD_ORIGINS = new Set(['https://waaiio.com', 'https://www.waaiio.com']);
const STAGING_ORIGIN = 'https://staging.waaiio.com';
const INVENTORY_TIMEOUT_MS = 8_000;
const CURRENCIES = new Set(Intl.supportedValuesOf('currency'));

export interface InvoiceNoticeRow {
  id: string;
  business_id: string;
  status: string;
  customer_phone: string | null;
  customer_name: string | null;
  customer_email?: string | null;
  reference_code: string;
  total_amount: number | string;
  currency: string;
  due_date?: string | null;
  token: string | null;
  token_expires_at: string | null;
  tax_snapshot?: unknown;
  tax_terms_locked_at?: string | null;
  subtotal?: number | string | null;
  tax_rate?: number | string | null;
  tax_amount?: number | string | null;
  discount_type?: string | null;
  discount_value?: number | string | null;
  discount_amount?: number | string | null;
  amount_paid?: number | string | null;
  notes?: string | null;
  terms?: string | null;
  invoice_items?: unknown[] | null;
}

export function invoiceSendable(status: string): boolean { return SENDABLE.has(status); }

/** New tokens have the existing 48-character form. Never turn an unsafe older token into a URL suffix. */
export function invoiceTokenValid(token: unknown): token is string {
  return typeof token === 'string' && TOKEN.test(token);
}

function phoneDigits(value: string | null | undefined): string | null {
  if (typeof value !== 'string' || !/^\+?[0-9 ()-]+$/.test(value)) return null;
  const digits = value.replace(/[^\d]/g, '');
  return /^[1-9]\d{6,14}$/.test(digits) ? digits : null;
}

function stageOrProductionInvoiceUrl(url: string, token: string): 'stage' | 'production' | null {
  if (!invoiceTokenValid(token)) return null;
  try {
    const dest = new URL(url);
    if (dest.protocol !== 'https:' || dest.username || dest.password || dest.port || dest.search || dest.hash
      || dest.pathname !== `/invoice/${token}` || url !== `${dest.origin}/invoice/${token}`) return null;
    if (isStagingWhatsAppRouting() && dest.origin === STAGING_ORIGIN) return 'stage';
    const stageIdentityPresent = process.env.VERCEL_PROJECT_ID === STAGING_APP_PROJECT_ID
      || process.env.NEXT_PUBLIC_SUPABASE_URL?.trim().replace(/\/$/,'') === STAGING_SUPABASE_URL;
    if (!stageIdentityPresent && process.env.WAAIIO_ENVIRONMENT === 'production'
      && PROD_ORIGINS.has(dest.origin) && canonicalPublicOrigin() === 'https://www.waaiio.com') return 'production';
    return null;
  } catch { return null; }
}

function validTerms(invoice: InvoiceNoticeRow): boolean {
  return invoiceSendable(invoice.status) && !!invoice.reference_code && CURRENCIES.has(invoice.currency)
    && (typeof invoice.total_amount === 'number' || typeof invoice.total_amount === 'string')
    && String(invoice.total_amount).trim() !== '' && Number.isFinite(Number(invoice.total_amount)) && Number(invoice.total_amount) >= 0
    && invoiceTokenValid(invoice.token) && !!invoice.token_expires_at
    && Date.parse(invoice.token_expires_at) > Date.now();
}

function orderedItems(items: unknown[] | null | undefined): unknown[] {
  return [...(items || [])].sort((a, b) => String((a as { id?: string })?.id).localeCompare(String((b as { id?: string })?.id)));
}

/** Compare the frozen terms and recipient, including the fields shown in the existing PDF. */
function sameInvoice(a: InvoiceNoticeRow, b: InvoiceNoticeRow): boolean {
  const fields = ['id', 'business_id', 'status', 'customer_phone', 'customer_name', 'customer_email',
    'reference_code', 'total_amount', 'currency', 'due_date', 'token', 'token_expires_at', 'tax_terms_locked_at',
    'subtotal', 'tax_rate', 'tax_amount', 'discount_type', 'discount_value', 'discount_amount', 'amount_paid',
    'notes', 'terms'] as const;
  return fields.every(k => (a[k] ?? null) === (b[k] ?? null))
    && stableJson(a.tax_snapshot ?? null) === stableJson(b.tax_snapshot ?? null)
    && stableJson(orderedItems(a.invoice_items)) === stableJson(orderedItems(b.invoice_items));
}

type TemplatePayload = NonNullable<Parameters<NonNullable<MessageSender['sendTemplate']>>[0]>;
export interface InvoiceNoticeScope {
  auth: SupabaseClient;
  db: SupabaseClient;
  userId: string;
  invoice: InvoiceNoticeRow;
  businessName: string;
  businessCountry: string | null;
  formattedAmount: string;
  dueDate: string;
  invoiceUrl: string;
  signal?: AbortSignal;
}

export interface PreparedInvoiceNotice {
  scope: InvoiceNoticeScope;
  phone: string;
  binding: Binding;
  template: TemplatePayload | null;
}

/** Reassert the existing authenticated owner/capability and exact RLS invoice before privileged use. */
async function currentBinding(scope: InvoiceNoticeScope): Promise<Binding | null> {
  scope.signal?.throwIfAborted();
  const { auth, db, invoice, userId } = scope;
  const { data: { user }, error: authError } = await auth.auth.getUser();
  if (authError || !user || user.id !== userId) return null;
  const guard = await requireCapability(auth, db, {
    businessId: invoice.business_id, userId, capability: 'invoice', action: 'create_new',
  });
  if (!guard.allowed) return null;
  const [{ data, error }, next] = await Promise.all([
    auth.from('invoices').select('*,invoice_items(*)').eq('id', invoice.id).eq('business_id', invoice.business_id).maybeSingle(),
    readBinding(db, invoice.business_id, { ownerId: userId, allowUnassignedSharedFallback: true }),
  ]);
  if (error || !data || !validTerms(data as InvoiceNoticeRow) || !sameInvoice(invoice, data as InvoiceNoticeRow)) return null;
  scope.signal?.throwIfAborted();
  return next && next.business.name === scope.businessName && next.business.country_code === scope.businessCountry ? next : null;
}

async function stillCurrent(prepared: PreparedInvoiceNotice): Promise<Binding | null> {
  try {
    const next = await currentBinding(prepared.scope);
    return next && sameBinding(prepared.binding, next)
      && prepared.binding.channel.phone_number === next.channel.phone_number
      && stageOrProductionInvoiceUrl(prepared.scope.invoiceUrl, prepared.scope.invoice.token!) ? next : null;
  } catch { return null; }
}

export async function prepareInvoiceNotice(scope: InvoiceNoticeScope): Promise<PreparedInvoiceNotice | null> {
  const phone = phoneDigits(scope.invoice.customer_phone);
  const environment = scope.invoice.token && stageOrProductionInvoiceUrl(scope.invoiceUrl, scope.invoice.token);
  if (!phone || !environment || !validTerms(scope.invoice)) return null;
  try {
    const binding = await currentBinding(scope);
    if (!binding) return null;
    const prepared: PreparedInvoiceNotice = { scope, phone, binding, template: null };
    if (!binding.resolved.cloud || !binding.resolved.sender.sendTemplate) return null;
    const deadline = Date.now() + INVENTORY_TIMEOUT_MS;
    const timeout = AbortSignal.timeout(INVENTORY_TIMEOUT_MS);
    const signal = scope.signal ? AbortSignal.any([scope.signal, timeout]) : timeout;
    const inventory = await readCompleteTemplateInventory({
      getTemplates: async params => {
        if (Date.now() >= deadline || !await stillCurrent(prepared) || Date.now() >= deadline) throw new Error('Invoice template scope changed');
        signal.throwIfAborted();
        const page = await binding.resolved.cloud!.getTemplates(params);
        if (Date.now() >= deadline) throw new Error('Invoice template inventory deadline');
        return page;
      },
    }, signal);
    if (Date.now() >= deadline || !await stillCurrent(prepared) || Date.now() >= deadline) return null;
    const canonical = SHARED_APPROVED_TEMPLATE_REFERENCE.find(t => t.name === NAME && t.language === LANGUAGE);
    const legacy = WAAIIO_TEMPLATES.find(t => t.name === NAME && t.language === LANGUAGE);
    const definition = environment === 'stage' && canonical ? {
      ...canonical, name: STAGE_NAME,
      components: canonical.components.map(c => c.type === 'BUTTONS'
        ? { ...c, buttons: c.buttons.map(button => ({ ...button, url: `${STAGING_ORIGIN}/invoice/{{1}}` })) } : c),
    } : canonical;
    const approved = inventory.filter(t => t.status === 'APPROVED' && t.category === 'UTILITY');
    if (definition && approved.some(t => matchesTemplateDefinition(t, definition))) {
      prepared.template = {
        to: phone, templateName: definition.name, languageCode: LANGUAGE,
        headerParams: [scope.businessName],
        templateParams: [scope.invoice.customer_name?.trim() || 'there', scope.businessName, scope.invoice.reference_code,
          scope.formattedAmount, scope.dueDate],
        buttonParams: [scope.invoice.token!], messageCategory: 'utility', billingPurpose: 'bill_sent', noRetry: true,
      };
    } else if (legacy && approved.some(t => matchesTemplateDefinition(t, legacy))) {
      prepared.template = {
        to: phone, templateName: NAME, languageCode: LANGUAGE,
        templateParams: [scope.businessName, scope.invoice.reference_code, scope.formattedAmount],
        messageCategory: 'utility', billingPurpose: 'bill_sent', noRetry: true,
      };
    }
    return prepared;
  } catch { return null; }
}

export type InvoiceNoticeOutcome = { status: 'accepted'; messageId: string; prepared: PreparedInvoiceNotice }
  | { status: 'denied' | 'uncertain' };

async function currentOpenSender(prepared: PreparedInvoiceNotice): Promise<MessageSender | null> {
  if (await businessChatWindowState(prepared.scope.db, prepared.scope.invoice.business_id, prepared.binding.channel, prepared.phone) !== 'open') return null;
  const binding = await stillCurrent(prepared);
  if (!binding || await businessChatWindowState(prepared.scope.db, prepared.scope.invoice.business_id, binding.channel, prepared.phone) !== 'open') return null;
  return binding.resolved.sender;
}

/** Existing financial admission stays in the sender. A failed/unknown provider call never gets another send. */
export async function sendInvoiceNotice(scope: InvoiceNoticeScope, fallbackText: string): Promise<InvoiceNoticeOutcome> {
  const prepared = await prepareInvoiceNotice(scope);
  if (!prepared) return { status: 'denied' };
  const next = await stillCurrent(prepared);
  if (!next) return { status: 'denied' };
  if (prepared.template) {
    try {
      const result = await next.resolved.sender.sendTemplate?.({
        ...prepared.template, currentEmissionAllowed: async () => Boolean(await stillCurrent(prepared)),
      });
      return isAcceptedWhatsAppSend(result)
        ? { status: 'accepted', messageId: result!.messageId!, prepared } : { status: 'uncertain' };
    } catch (error) {
      if (error instanceof GateBlockError) return { status: 'denied' };
      if (!(error instanceof MetaApiError && error.httpStatus === 400
        && (error.metaErrorCode === 132000 || error.metaErrorCode === 132012))) return { status: 'uncertain' };
      // A definitive provider shape rejection alone may use an independently authorized service reply.
    }
  }
  try {
    const sender = await currentOpenSender(prepared);
    if (!sender) return { status: 'denied' };
    const result = await sender.sendText({
      to: prepared.phone, text: fallbackText, messageCategory: 'service', billingPurpose: 'bill_sent', noRetry: true,
      currentEmissionAllowed: async () => Boolean(await currentOpenSender(prepared)),
    });
    return isAcceptedWhatsAppSend(result)
      ? { status: 'accepted', messageId: result.messageId!, prepared } : { status: 'uncertain' };
  } catch (error) { return { status: error instanceof GateBlockError ? 'denied' : 'uncertain' }; }
}

export async function authorizedInvoiceDocumentSender(prepared: PreparedInvoiceNotice) {
  try {
    const sender = await currentOpenSender(prepared);
    return sender ? { sender, currentEmissionAllowed: async () => Boolean(await currentOpenSender(prepared)) } : null;
  } catch { return null; }
}
