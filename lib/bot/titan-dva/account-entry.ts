import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { BotSession } from '../bot-types';
import { recognizeNavigationCommand } from '../inbound-command-normalization';
import type { MessageSender } from '@/lib/channels/message-sender';
import { encryptToken, decryptStoredToken, isEncryptedToken } from '@/lib/encryption';
import { normaliseEmail, normalisePhone } from '@/lib/shop/web-checkout-code';
import { TitanDvaAccountService, type TitanDvaAccountResult, type TitanDvaCustomerScope } from '@/lib/payments/titan-dva/account-service';
import { titanDvaEntryEnabled, titanDvaStagingConfig } from '@/lib/payments/titan-dva/config';
import { TitanDvaPaystack } from '@/lib/payments/titan-dva/paystack';
import { withDvaReadyQaLostResponse } from '@/lib/payments/titan-dva/ready-notice-qa';
import { authorizeDvaInlineReady, completeDvaPendingPrompt, completeDvaReadyAttempt, DVA_PENDING_CHECK, DVA_PENDING_PROMISE, DVA_REVIEW_CHECK, prepareDvaInlineReady, prepareDvaReadyPrompt } from '@/lib/payments/titan-dva/ready-notice';

const DRAFT_KEY = '_titan_dva';
const DRAFT_TTL = 15 * 60 * 1000;
const WORDING_VERSION = 'dv-w2-2026-12-16';
const STOP_VERSION = 'dv-w12-2026-12-16';

type Draft = {
  nonce: string;
  expiresAt: number;
  phase: 'name' | 'email' | 'code' | 'consent' | 'manage' | 'stop';
  firstName?: string;
  lastName?: string;
  email?: string;
  challengeId?: string;
  wording?: string;
  scope: TitanDvaCustomerScope;
};

type Service = Pick<TitanDvaAccountService, 'readAccount' | 'reconcile' | 'issueEmailChallenge' | 'verifyEmailChallenge' | 'begin' | 'withdrawConsent'>;

export const isDvaEntryPostback = (text: string): boolean => /^dva:/i.test(text);
export const hasDvaEntryDraft = (session: BotSession | null | undefined): boolean => session?.session_data?.[DRAFT_KEY] !== undefined;

const fallback = (shop: string) => `Sorry, we couldn't set up your account number for ${shop} right now.\n\nYou can still pay for your orders the usual way.`;
const unavailable = "Account numbers aren't available right now.\n\nYou can still pay for your orders the usual way.";
const stopWording = (shop: string) => `🛑 Stop your ${shop} account number?\n\nPlease don't send money to it after this.`;

/** Uncertified account-name/withdrawal promises are omitted as specified by the approved wording. */
function consentWording(shop: string): string {
  return `Before we set it up:\n\n• We'll share your name, email and phone number with Paystack, our payment partner, and its partner bank Test Bank, to create your account number. They keep this information under their own rules, even if you stop the number later.\n\n• Money you send to it goes to ${shop}'s payments through Waaiio.\n\n• The number is only for paying ${shop}.\n\n• You can stop it any time from the menu.\n\n• If you send money that isn't for an order, or more than an order's total, it can be sent back to you, minus Paystack's charge.\n\nDo you agree?`;
}

function sealDraft(draft: Draft): string | null {
  try {
    const sealed = encryptToken(JSON.stringify(draft));
    return isEncryptedToken(sealed) ? sealed : null;
  } catch { return null; }
}

function unsealDraft(session: BotSession, scope: TitanDvaCustomerScope): Draft | null {
  try {
    const stored = session.session_data[DRAFT_KEY];
    if (typeof stored !== 'string' || !isEncryptedToken(stored)) return null;
    const draft = JSON.parse(decryptStoredToken(stored)) as Draft;
    if (draft.scope?.businessId !== scope.businessId || draft.scope?.customerId !== scope.customerId
      || draft.scope?.phone !== scope.phone || !Number.isFinite(draft.expiresAt)
      || draft.expiresAt <= Date.now() || typeof draft.nonce !== 'string') return null;
    return draft;
  } catch { return null; }
}

function makeService(db: SupabaseClient, scope: TitanDvaCustomerScope, currentSession: () => Promise<boolean>): Service | null {
  if (!titanDvaEntryEnabled()) return null;
  const config = titanDvaStagingConfig();
  if (!config) return null;
  try {
    const provider = new TitanDvaPaystack(config.provider);
    const accountProvider = withDvaReadyQaLostResponse(provider, config, scope, async () => {
      if (!await currentSession()) return false;
      // The established private account read reasserts the verified phone,
      // tenant, rollout and current pending account before the QA fault.
      const { data, error } = await db.rpc('svc_dva_read_account', {
        p_business_id: scope.businessId, p_customer_id: scope.customerId, p_phone: scope.phone,
      });
      return !error && data?.status === 'pending' && typeof data.account_id === 'string'
        && await currentSession();
    });
    return new TitanDvaAccountService(db, accountProvider, config.emailHmacSecret);
  } catch { return null; }
}

/** Consent is a provider-authenticated interactive tap, never typed, guessed or voice-transcribed. */
function tapped(text: string, type: string, messageId: string | undefined, action: string, draft: Draft): boolean {
  return type === 'button' && Boolean(messageId) && text === `dva:${action}:${draft.nonce}`;
}

function validName(s: unknown): s is string {
  return typeof s === 'string' && s.trim().length > 0 && s.trim().length <= 100 && !/[\u0000-\u001f\u007f]/.test(s);
}

function parseName(input: string): [string, string] | null {
  const match = input.trim().match(/^(\p{L}[\p{L}\p{M}'’-]*)\s+([\p{L}\p{M}'’ -]+)$/u);
  return match && validName(match[1]) && validName(match[2]) ? [match[1], match[2].trim()] : null;
}

function accountText(shop: string, result: Extract<TitanDvaAccountResult, { status: 'active' }>, feeReady: boolean): string {
  // Displayed only in the authenticated customer's chat by the tenant-bound sender.
  const bank = result.bankSlug === 'test-bank' ? 'Test Bank' : 'Paystack-Titan';
  const details = `Your ${shop} account number ✅\n\nBank: ${bank}\nAccount number: ${result.accountNumber}\nAccount name: ${result.accountName}`;
  return details + '\n\n' + (feeReady ? `Save it. When you order from ${shop}, transfer the exact order amount to this number and we'll confirm it automatically.` : unavailable);
}

/** Use the email provider directly here to avoid the generic dev/error logger retaining the OTP. */
async function sendCodeEmail(to: string, shop: string, code: string, challengeId: string): Promise<boolean> {
  if (!process.env.RESEND_API_KEY) return false;
  try {
    const { Resend } = await import('resend');
    const result = await new Resend(process.env.RESEND_API_KEY).emails.send({
      from: process.env.EMAIL_FROM || 'Waaiio <noreply@waaiio.com>',
      to,
      subject: `Your Waaiio code: ${code}`,
      text: `Hi,\n\nYour code to set up your ${shop} account number on WhatsApp is ${code}. It works for 10 minutes.\n\nIf you didn't ask for this, you can ignore this email.\n\nWaaiio`,
    }, { idempotencyKey: `titan-dva-email-${challengeId}` });
    return Boolean(result.data?.id) && !result.error;
  } catch { return false; }
}

/** Eligibility is checked at render and again by every mutating service RPC. */
export async function dvaAccountMenuRow(db: SupabaseClient, businessId: string, customerId: string | null, sessionId: string, phone: string, canEnroll = true) {
  const normalizedPhone = normalisePhone(phone);
  if (!titanDvaEntryEnabled() || !customerId || !normalizedPhone) return null;
  try {
    const { data, error } = await db.rpc('svc_dva_eligibility', {
      p_business_id: businessId, p_customer_id: customerId,
    });
    if (error || data?.available !== true) return null;
    const allowEnrollment = canEnroll && data.can_enroll === true;
    if (!allowEnrollment) {
      // The approved initial enrollment is English-only; an existing account
      // remains manageable even after the customer changes language.
      const account = await db.rpc('svc_dva_read_account', { p_business_id: businessId, p_customer_id: customerId, p_phone: normalizedPhone });
      if (account.error || !['active', 'pending'].includes(account.data?.status)) return null;
    }
    return { title: 'My account number', description: allowEnrollment ? 'Set up or manage your payment number' : 'Manage your payment number', postbackText: `dva:open:${businessId}:${sessionId}` };
  } catch { return null; }
}

/** Offer only when this exact order is fully paid and finalization is complete. */
export async function dvaPaidOrderOffer(
  db: SupabaseClient,
  args: { businessId: string; shopName: string; customerId: string | null; phone: string; sessionId: string; orderId: unknown },
): Promise<{ orderId: string; body: string; buttons: Array<{ id: string; title: string }> } | null> {
  if (!titanDvaEntryEnabled() || !args.customerId || typeof args.orderId !== 'string'
    || !/^[a-f0-9-]{36}$/i.test(args.orderId)) return null;
  const phone = normalisePhone(args.phone);
  if (!phone) return null;
  try {
    const order = await db.from('orders').select('id,total_amount')
      .eq('id', args.orderId).eq('business_id', args.businessId).eq('user_id', args.customerId).maybeSingle();
    const total = Number(order.data?.total_amount);
    if (order.error || !order.data || !Number.isFinite(total) || total <= 0) return null;
    const payment = await db.from('payments').select('id').eq('order_id', args.orderId)
      .eq('business_id', args.businessId).eq('status', 'success').eq('currency', 'NGN')
      .not('finalization_completed_at', 'is', null).gte('amount', total).limit(1).maybeSingle();
    if (payment.error || !payment.data) return null;
    const eligible = await db.rpc('svc_dva_eligibility', { p_business_id: args.businessId, p_customer_id: args.customerId });
    if (eligible.error || eligible.data?.available !== true || eligible.data?.can_enroll !== true) return null;
    const fee = await db.rpc('svc_dva_fee_preflight', {p_business_id: args.businessId, p_amount: total});
    if (fee.error || fee.data?.ready !== true) return null;
    const account = await db.rpc('svc_dva_read_account', {
      p_business_id: args.businessId, p_customer_id: args.customerId, p_phone: phone,
    });
    if (account.error || account.data?.status !== 'missing') return null;
    const suffix = `${args.businessId}:${args.sessionId}:${args.orderId}`;
    return {
      orderId: args.orderId,
      body: `Want your own account number for ${args.shopName}? 🏦

It's yours to keep. Next time, just transfer to it from any bank app and your order is confirmed automatically — no screenshot needed.`,
      buttons: [
        { id: `dva:offer:${suffix}`, title: 'Yes, set it up' },
        { id: `dva:no:${suffix}`, title: 'No thanks' },
      ],
    };
  } catch { return null; }
}

/** Exact open order and eligible account only; this private hint never reaches the transcript. */
export async function dvaCheckoutHint(db: SupabaseClient, args: {
  businessId: string; shopName: string; customerId: string | null; phone: string; sessionId: string; orderId: unknown;
}): Promise<{ kind: 'active'; body: string } | { kind: 'missing'; body: string; button: { id: string; title: string } } | null> {
  if (!titanDvaEntryEnabled() || !args.customerId || typeof args.orderId !== 'string' || !/^[a-f0-9-]{36}$/i.test(args.orderId)) return null;
  const phone=normalisePhone(args.phone);
  if (!phone) return null;
  try {
    const {data,error}=await db.rpc('svc_dva_checkout_hint',{
      p_order_id:args.orderId,p_business_id:args.businessId,p_customer_id:args.customerId,p_phone:phone,
    });
    if (error) return null;
    if (data?.status==='missing') return {kind:'missing',body:'Get my own account number',button:{
      id:`dva:checkout:${args.businessId}:${args.sessionId}:${args.orderId}`,title:'Yes, set it up',
    }};
    const total=Number(data?.total_amount);
    if (data?.status!=='active' || typeof data.account_number!=='string' || !/^\d{10}$/.test(data.account_number)
      || data.bank_slug!=='test-bank' || !Number.isFinite(total) || total<=0) return null;
    const amount=new Intl.NumberFormat('en-NG',{style:'currency',currency:'NGN'}).format(total);
    return {kind:'active',body:`Pay ${amount} to your ${args.shopName} account number:\nTest Bank · ${data.account_number}\n\nWe'll confirm automatically when it arrives.`};
  } catch { return null; }
}

export interface DvaEntryRequest {
  db: SupabaseClient;
  sender: MessageSender;
  session: BotSession;
  from: string;
  text: string;
  messageType: string;
  messageId?: string;
  tappedMessageId: string | null;
  channelId: string;
  /** Exact shared selection version, or null for the dedicated merchant. */
  sharedVersion: number | null;
  /** Verified shop from the canonical authenticated channel. */
  shopName: string;
  /** Existing gate: current recipient/customer/shop/channel are still eligible to receive messages. */
  allowed: () => Promise<boolean>;
  /** Return to existing safe menu after private interaction. */
  resumeMenu: (session: BotSession) => Promise<void>;
  /** Apply ordinary explicit menu/restart/exit navigation after our private draft is removed. */
  navigate: (session: BotSession, command: 'menu' | 'restart' | 'exit') => Promise<void>;
}

/**
 * Consumes private DVA input before generic transcripts, classification or
 * business routing. Every transition claims the exact session revision.
 * No message content, OTP, email, contact, provider response or account
 * number is emitted into ordinary transcripts or diagnostics.
 */
export async function handleDvaAccountEntry(req: DvaEntryRequest): Promise<void> {
  const { db, sender, from, text, messageType, messageId, tappedMessageId, shopName } = req;
  let session = req.session;
  const phone = normalisePhone(from);
  if (!phone || !session.business_id || !session.user_id || session.whatsapp_number !== from || !session.is_active
    || session.session_data._inbound_channel_id !== req.channelId
    || !Number.isFinite(Date.parse(session.expires_at)) || Date.parse(session.expires_at) <= Date.now()) return;
  const scope = { businessId: session.business_id, customerId: session.user_id, phone };
  const readCurrent = async (): Promise<BotSession | null> => {
    const result = req.sharedVersion !== null
      ? await db.rpc('get_shared_conversation', { p_phone: from, p_channel_id: req.channelId })
      : await db.rpc('get_bot_context', { p_phone: from, p_business_id: scope.businessId });
    const data = result.data;
    const row = data?.session as BotSession | undefined;
    if (result.error || !row || row.id !== session.id || row.version !== session.version || !row.is_active
      || row.whatsapp_number !== from || row.business_id !== scope.businessId || row.user_id !== scope.customerId
      || row.current_step !== session.current_step
      || row.session_data._inbound_channel_id !== req.channelId
      || !Number.isFinite(Date.parse(row.expires_at)) || Date.parse(row.expires_at) <= Date.now()
      || (req.sharedVersion !== null && (data.business_id !== scope.businessId || data.version !== req.sharedVersion))) return null;
    return row;
  };
  const claim = async (draft: Draft | null, toAccountMenu = false): Promise<boolean> => {
    if (!await readCurrent()) return false;
    const sessionData = { ...session.session_data };
    if (draft) {
      const sealed = sealDraft(draft);
      if (!sealed) return false;
      sessionData[DRAFT_KEY] = sealed;
    } else delete sessionData[DRAFT_KEY];
    const step = toAccountMenu ? 'my_account_menu' : session.current_step;
    if (toAccountMenu) sessionData.active_capability = 'my_account';
    const result = await db.rpc('update_session_cas', {
      p_session_id: session.id, p_expected_version: session.version,
      p_current_step: step, p_session_data: sessionData,
    });
    if (result.error || !result.data?.success || !Number.isSafeInteger(result.data.version)) return false;
    session = { ...session, current_step: step, session_data: sessionData, version: result.data.version };
    return Boolean(await readCurrent());
  };
  const canSend = async () => Boolean(await readCurrent()) && await req.allowed();
  const sendText = async (body: string) => {
    if (!await canSend()) return;
    sender.bindBusiness?.(scope.businessId);
    try { return await sender.sendText({ to: from, text: body, noRetry: true }); } catch { /* Keep sensitive response material out of ordinary error logging. */ }
  };
  const sendButtons = async (body: string, buttons: Array<{ title: string; id: string }>) => {
    if (!await canSend()) return;
    sender.bindBusiness?.(scope.businessId);
    try { await sender.sendButtons({ to: from, body, buttons, noRetry: true }); } catch { /* Same private boundary. */ }
  };
  const sendManageMenu = async (draft: Draft) => {
    if (!await canSend()) return;
    sender.bindBusiness?.(scope.businessId);
    try { await sender.sendList({ to: from, title: 'My account number', body: 'Choose an option.',
      buttonLabel: 'Options', items: [
        { title: 'Stop my account number', postbackText: `dva:ask_stop:${draft.nonce}` },
        { title: 'Back', postbackText: `dva:back:${draft.nonce}` },
      ], noRetry: true }); } catch { /* Same private boundary. */ }
  };
  const finish = async (body?: string) => {
    if (!await claim(null)) return;
    if (body) await sendText(body);
    if (await canSend()) await req.resumeMenu(session);
  };
  const guardTap = async (): Promise<boolean> => {
    if (!messageId || !tappedMessageId || !['button', 'list'].includes(messageType)) return false;
    const { data, error } = await db.from('message_send_attempts').select('id')
      .eq('meta_message_id', tappedMessageId).eq('business_id', scope.businessId)
      .eq('recipient_phone', from).eq('channel_id', req.channelId).limit(1).maybeSingle();
    return !error && Boolean(data);
  };

  const feeReady = async (): Promise<boolean> => {
    try {
      const fee = await db.rpc('svc_dva_fee_preflight', {p_business_id: scope.businessId});
      return !fee.error && fee.data?.ready === true;
    } catch { return false; }
  };
  const showInline = async (service: Service, accountId: string, token?: string) => {
    let messageId: string | undefined;
    let dispatched = false;
    try {
      const current = await service.readAccount(scope);
      if (current.status !== 'active' || current.accountId !== accountId) return;
      const body = accountText(shopName, current, await feeReady());
      if (!token) { await sendText(body); return; }
      // The exact claim remains recoverable until the final private-session
      // check and SQL barrier authorize this single inline provider attempt.
      if (!await authorizeDvaInlineReady(db,{...scope,accountId},req.channelId,token,canSend)) return;
      dispatched = true;
      sender.bindBusiness?.(scope.businessId);
      try {
        const sent = await sender.sendText({to:from,text:body,noRetry:true});
        if (sent.success !== false) messageId = sent.messageId;
      } catch { /* The outcome may be ambiguous; never repeat the attempt. */ }
    } catch { /* Current private account or session could not be established. */ }
    finally {
      if (token) await completeDvaReadyAttempt(db,accountId,token,
        dispatched ? (messageId ? 'sent' : 'indeterminate') : 'pending',messageId);
    }
  };
  const showPending = async (service: Service, accountId: string) => {
    if (!await canSend()) return;
    const prompt = await prepareDvaReadyPrompt(db,{...scope,accountId},req.channelId);
    if (prompt.status === 'inline' || prompt.status === 'active') {
      await showInline(service,accountId,prompt.status === 'inline' ? prompt.token : undefined);
    } else if (prompt.status === 'pending') {
      try { await sendText(DVA_PENDING_PROMISE); }
      finally { await completeDvaPendingPrompt(db,accountId,prompt.token); }
    } else if (prompt.status === 'manual') {
      // An uncertain admission may have raced with activation. Never report
      // pending after the current private account has become active.
      const current = await service.readAccount(scope);
      if (current.status === 'pending' && current.accountId === accountId) await sendText(DVA_PENDING_CHECK);
      else if (current.status === 'review' || current.status === 'unavailable') await sendText(DVA_REVIEW_CHECK);
    }
    // A readiness notice has crossed its dispatch barrier; the current menu
    // remains available without an automatic competing response.
  };

  const detectedLanguage = session.session_data._detected_language;
  const canEnroll = detectedLanguage == null || detectedLanguage === 'en';
  const service = makeService(db, scope, canSend);
  if (!service || !await req.allowed()) {
    if (hasDvaEntryDraft(session)) await claim(null);
    return;
  }
  const existing = unsealDraft(session, scope);
  if (hasDvaEntryDraft(session) && !existing) {
    await finish(unavailable);
    return;
  }
  if (!existing) {
    // Start from the exact displayed tenant-bound menu or paid-order offer.
    const menuTap = session.current_step === 'my_account_menu' && messageType === 'list'
      && text === `dva:open:${scope.businessId}:${session.id}`;
    const offeredOrderId = session.session_data._titan_dva_offer_order_id;
    const offerTap = session.current_step === 'post_completion' && messageType === 'button'
      && typeof offeredOrderId === 'string' && offeredOrderId === session.session_data.order_id
      && text === `dva:offer:${scope.businessId}:${session.id}:${offeredOrderId}`;
    const checkoutOrder=session.session_data._titan_dva_checkout_order;
    const checkoutTap=session.current_step==='await_order_payment' && messageType==='button'
      && typeof checkoutOrder==='string' && checkoutOrder===session.session_data.order_id
      && text===`dva:checkout:${scope.businessId}:${session.id}:${checkoutOrder}`;
    if ((!menuTap && !offerTap && !checkoutTap) || (!canEnroll && !menuTap) || !await guardTap()) return;
    if (checkoutTap) {
      const fresh=await dvaCheckoutHint(db,{businessId:scope.businessId,shopName,customerId:scope.customerId,phone:from,sessionId:session.id,orderId:checkoutOrder});
      if (fresh?.kind!=='missing') return;
    }
    if (offerTap && !await dvaPaidOrderOffer(db, { businessId: scope.businessId, shopName,
      customerId: scope.customerId, phone: from, sessionId: session.id, orderId: offeredOrderId })) return;
    if (!await claim(null, offerTap)) return;
    const { data: eligible, error: eligibleError } = await db.rpc('svc_dva_eligibility', {
      p_business_id: scope.businessId, p_customer_id: scope.customerId,
    });
    if (eligibleError || eligible?.available !== true) return;
    let account = await service.readAccount(scope);
    // A prior provider create may have succeeded even if its response was lost.
    // Re-query the exact existing account once; reconcile never dispatches a second create.
    const wasPending = account.status === 'pending';
    if (account.status === 'pending') account = await service.reconcile(scope, account.accountId);
    if (account.status === 'active') {
      const draft: Draft = { nonce: randomUUID(), expiresAt: Date.now()+DRAFT_TTL, phase: 'manage', scope };
      if (!await claim(draft)) return;
      // Re-read the account after the session claim, so a stale display
      // cannot expose a number already withdrawn or made ineligible.
      const current = await service.readAccount(scope);
      if (current.status !== 'active') { await finish(unavailable); return; }
      if (wasPending && await canSend()) {
        const inline = await prepareDvaInlineReady(db,{...scope,accountId:current.accountId},req.channelId);
        if (inline.status === 'inline') await showInline(service,current.accountId,inline.token);
        else if (inline.status === 'active') await sendText(accountText(shopName,current,await feeReady()));
      } else await sendText(accountText(shopName, current, await feeReady()));
      await sendManageMenu(draft);
      return;
    }
    if (account.status === 'pending' || account.status === 'review') {
      const draft: Draft = { nonce: randomUUID(), expiresAt: Date.now()+DRAFT_TTL, phase: 'manage', scope };
      if (!await claim(draft)) return;
      if (account.status === 'pending') await showPending(service,account.accountId);
      else await sendText(DVA_REVIEW_CHECK);
      await sendManageMenu(draft);
      return;
    }
    if (!canEnroll || eligible.can_enroll !== true || account.status !== 'fallback') { await finish(unavailable); return; }
    const { data: profile, error } = await db.from('profiles').select('first_name,last_name')
      .eq('id', scope.customerId).maybeSingle();
    if (error) { await finish(unavailable); return; }
    const profileHasName = validName(profile?.first_name) && validName(profile?.last_name);
    const draft: Draft = { nonce: randomUUID(), expiresAt: Date.now()+DRAFT_TTL, phase: profileHasName ? 'email' : 'name', scope,
      ...(profileHasName ? { firstName: profile!.first_name.trim(), lastName: profile!.last_name.trim() } : {}) };
    if (!await claim(draft)) return;
    await sendText(profileHasName ? "What's your email address? Paystack needs it to set up your account number."
      : "What's your first and last name, as on your bank account? (Example: Ada Okafor)");
    return;
  }

  // A draft exclusively consumes the customer's replies. Typed navigation
  // abandons it; unrelated machine taps are swallowed without mutating state.
  const navigation = messageType === 'text' ? recognizeNavigationCommand(text) : null;
  if (navigation === 'menu' || navigation === 'restart' || navigation === 'exit') {
    if (await claim(null) && await canSend()) await req.navigate(session, navigation);
    return;
  }
  if (messageType === 'text' && (navigation || /^(hi|hello)$/i.test(text.trim()))) {
    await finish();
    return;
  }
  if (!canEnroll && existing.phase !== 'manage' && existing.phase !== 'stop') {
    await finish(unavailable);
    return;
  }
  if (tapped(text, messageType, messageId, 'cancel', existing) && await guardTap()) {
    await finish();
    return;
  }
  if (!await readCurrent()) return;
  if (!['manage', 'stop'].includes(existing.phase) && !await feeReady()) { await finish(unavailable); return; }

  if (existing.phase === 'name' && messageType === 'text') {
    const name = parseName(text);
    if (!name) { await sendText("What's your first and last name, as on your bank account? (Example: Ada Okafor)"); return; }
    if (!await claim({ ...existing, phase: 'email', firstName: name[0], lastName: name[1] })) return;
    await sendText("What's your email address? Paystack needs it to set up your account number.");
    return;
  }

  async function issue(email: string, resend: boolean) {
    // Claim before creating the challenge/email. A competing delivery cannot
    // send a duplicate from this same version.
    if (!await claim({ ...existing!, email })) return;
    const issued = await service!.issueEmailChallenge(scope, email);
    if (issued.status !== 'issued') { await finish(unavailable); return; }
    if (!await canSend()) return;
    if (!await sendCodeEmail(email, shopName, issued.code, issued.challengeId)) {
      await finish(unavailable);
      return;
    }
    if (!await claim({ ...existing!, phase: 'code', email, challengeId: issued.challengeId, expiresAt: Date.now()+DRAFT_TTL })) return;
    await sendText(resend ? `We've sent a new code to ${email}. It works for 10 minutes.`
      : `We've sent a 6-digit code to ${email}. Please type it here.`);
  }

  if (existing.phase === 'email' && messageType === 'text') {
    const email = normaliseEmail(text);
    if (!email) { await sendText("What's your email address? Paystack needs it to set up your account number."); return; }
    await issue(email, false);
    return;
  }

  if (existing.phase === 'code' && messageType === 'text' && existing.email && existing.challengeId) {
    if (/^resend$/i.test(text)) { await issue(existing.email, true); return; }
    if (!/^\d{6}$/.test(text)) {
      await sendText("That code didn't work. Type the code from your latest email, or reply RESEND for a new one.");
      return;
    }
    if (!await claim(existing)) return;
    const verification = await service.verifyEmailChallenge(scope, existing.email, existing.challengeId, text);
    if (verification.status !== 'verified') {
      if (verification.status === 'invalid') await sendText("That code didn't work. Type the code from your latest email, or reply RESEND for a new one.");
      else await finish(unavailable);
      return;
    }
    const wording = consentWording(shopName);
    // WhatsApp truncates overlong interactive bodies. The consent hash must
    // describe exactly the text the customer was shown.
    if (wording.length > 1024) { await finish(unavailable); return; }
    const approved: Draft = { ...existing, nonce: randomUUID(), phase: 'consent', wording };
    if (!await claim(approved)) return;
    await sendButtons(approved.wording!, [
      { id: `dva:agree:${approved.nonce}`, title: 'I agree' },
      { id: `dva:cancel:${approved.nonce}`, title: 'Cancel' },
    ]);
    return;
  }

  if (existing.phase === 'consent' && tapped(text, messageType, messageId, 'agree', existing)
    && existing.wording && existing.firstName && existing.lastName && existing.challengeId && await guardTap()) {
    if (!await claim(null)) return;
    if (!await canSend()) return;
    const result = await service.begin(scope, existing.challengeId, existing.firstName, existing.lastName, {
      decision: 'agree', version: WORDING_VERSION, renderedText: existing.wording, inboundMessageId: messageId!,
    });
    if (result.status === 'active') await sendText(accountText(shopName, result, await feeReady()));
    else if (result.status === 'pending') await showPending(service,result.accountId);
    else if (result.status === 'review') await sendText(DVA_REVIEW_CHECK);
    else await sendText(result.status === 'limited' ? unavailable : fallback(shopName));
    if (await canSend()) await req.resumeMenu(session);
    return;
  }

  if (existing.phase === 'manage' && messageType === 'list' && await guardTap()) {
    if (text === `dva:back:${existing.nonce}`) { await finish(); return; }
    if (text === `dva:ask_stop:${existing.nonce}`) {
      const confirmation: Draft = { ...existing, nonce: randomUUID(), phase: 'stop', wording: stopWording(shopName) };
      if (!await claim(confirmation)) return;
      await sendButtons(confirmation.wording!, [
        { id: `dva:stop:${confirmation.nonce}`, title: 'Stop it' },
        { id: `dva:cancel:${confirmation.nonce}`, title: 'Keep it' },
      ]);
      return;
    }
  }

  if (existing.phase === 'stop' && tapped(text, messageType, messageId, 'stop', existing)
    && existing.wording && await guardTap()) {
    if (!await claim(null)) return;
    const result = await service.withdrawConsent(scope, {
      decision: 'withdraw', version: STOP_VERSION, renderedText: existing.wording, inboundMessageId: messageId!,
    });
    await sendText(result.status === 'withdrawn' ? `✅ Done. Your ${shopName} account number is stopped.` : unavailable);
    if (await canSend()) await req.resumeMenu(session);
  }
}
