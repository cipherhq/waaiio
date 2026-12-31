/**
 * Meta WhatsApp Cloud API Service
 *
 * Direct integration with Meta's WhatsApp Cloud API
 * for businesses that connect their own WhatsApp number.
 * Used for all connection methods (shared and dedicated numbers).
 *
 * Docs: https://developers.facebook.com/docs/whatsapp/cloud-api
 */

import { logger } from '@/lib/logger';
import { MetaApiError } from './meta-api-error';
import { captureSend, captureTripwire, shouldCapture } from '@/lib/bot-capture/capture-switch';
import * as flowAssets from '@/lib/whatsapp-forms/meta-flow-asset';
import { partyRsvpFormsEnabled } from '@/lib/whatsapp-forms/release-gate';
import { fetchUploadSource, isUploadSourceAllowed, MEDIA_UPLOAD_BUDGET_MS, nextUploadSliceMs, type UploadMediaKind } from './media-upload';

export interface MetaCloudCredentials {
  accessToken: string;
  phoneNumberId: string;
  wabaId?: string;
}

export interface CloudTextMessage {
  to: string;
  text: string;
}

export interface CloudTemplateMessage {
  to: string;
  templateName: string;
  languageCode?: string;
  components?: Array<{
    type: 'header' | 'body' | 'button';
    /** Button components only: 'url' or 'quick_reply', and the button's position. */
    sub_type?: string;
    index?: number;
    parameters: Array<{ type: 'text'; text: string } | { type: 'payload'; payload: string }>;
  }>;
}

export interface CloudInteractiveListMessage {
  to: string;
  headerText?: string;
  bodyText: string;
  footerText?: string;
  buttonText: string;
  sections: Array<{
    title: string;
    rows: Array<{ id: string; title: string; description?: string }>;
  }>;
}

export interface CloudInteractiveButtonMessage {
  to: string;
  bodyText: string;
  buttons: Array<{ id: string; title: string }>;
  footerText?: string;
}

export interface CloudImageMessage {
  to: string;
  imageUrl: string;
  caption?: string;
  /** Already-uploaded WhatsApp media id; sent instead of the link. */
  mediaId?: string;
}

export interface CloudDocumentMessage {
  to: string;
  documentUrl: string;
  filename: string;
  caption?: string;
  /** Already-uploaded WhatsApp media id; sent instead of the link. */
  mediaId?: string;
}

// ── Template Types ──

export interface TemplateComponent {
  type: 'HEADER' | 'BODY' | 'FOOTER' | 'BUTTONS';
  format?: 'TEXT' | 'IMAGE' | 'VIDEO' | 'DOCUMENT';
  text?: string;
  example?: { header_text?: string[]; body_text?: string[][] };
  buttons?: Array<{
    type: 'PHONE_NUMBER' | 'URL' | 'QUICK_REPLY';
    text: string;
    phone_number?: string;
    url?: string;
    example?: string[];
  }>;
}

export interface MessageTemplate {
  id: string;
  name: string;
  status: 'APPROVED' | 'PENDING' | 'REJECTED' | 'PAUSED' | 'DISABLED';
  category: 'UTILITY' | 'MARKETING' | 'AUTHENTICATION';
  language: string;
  components: TemplateComponent[];
  quality_score?: { score: string };
  parameter_format?: string;
}

export interface CreateTemplateInput {
  name: string;
  language: string;
  category: 'UTILITY' | 'MARKETING' | 'AUTHENTICATION';
  components: TemplateComponent[];
  allow_category_change?: boolean;
}

/**
 * A Meta numeric error code or subcode, bounded so an arbitrary provider value is
 * never carried into an error or a log line verbatim.
 */
export function boundedCode(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 10_000_000 ? value : undefined;
}

/** Safe structured template creation rejection for callers that must distinguish uncertainty. */
export class TemplateCreateError extends Error {
  constructor(readonly httpStatus: number, readonly code?: number, readonly subcode?: number) {
    super('Template creation not acknowledged');
    this.name = 'TemplateCreateError';
  }
}

interface CloudApiResponse {
  messaging_product: string;
  contacts: Array<{ input: string; wa_id: string }>;
  messages: Array<{ id: string }>;
}

export class MetaCloudService {
  private readonly accessToken: string;
  private readonly phoneNumberId: string;
  private readonly wabaId: string;
  private readonly baseUrl = `https://graph.facebook.com/${process.env.META_GRAPH_API_VERSION || 'v22.0'}`;
  /** #1070: after one upload times out, use `link` for the rest of this request. */
  private mediaUploadDisabled = false;
  /** Upload time used by this instance (one per request); capped by MEDIA_UPLOAD_TOTAL_BUDGET_MS. */
  private mediaUploadSpentMs = 0;

  constructor(credentials?: MetaCloudCredentials) {
    this.accessToken = (credentials?.accessToken || process.env.META_CLOUD_ACCESS_TOKEN || '').trim();
    this.phoneNumberId = (credentials?.phoneNumberId || process.env.META_CLOUD_PHONE_NUMBER_ID || '').trim();
    this.wabaId = (credentials?.wabaId || process.env.META_CLOUD_WABA_ID || '').trim();
  }

  /** The resolver supplies decrypted server credentials. Verify the pin without exposing them. */
  matchesCredentials(expected: MetaCloudCredentials): boolean {
    return this.accessToken === expected.accessToken && this.phoneNumberId === expected.phoneNumberId
      && this.wabaId === expected.wabaId;
  }

  nativeFlowAssets(expectedWabaId: string) {
    if (!expectedWabaId || this.wabaId !== expectedWabaId) throw new Error('Native Flow account mismatch.');
    return {
      create: (name: string) => flowAssets.createFlowAsset(this.accessToken, expectedWabaId, name, ['SIGN_UP']),
      upload: (id: string, json: Record<string, unknown>) => flowAssets.uploadFlowJson(this.accessToken, id, json),
      publish: (id: string) => flowAssets.publishFlow(this.accessToken, id),
      status: (id: string) => flowAssets.getFlowStatus(this.accessToken, id),
    };
  }

  /** #1005: the reusable party RSVP form, authorized by its own switch, not merchant native forms. */
  partyRsvpFlowAssets(expectedWabaId: string) {
    if (!expectedWabaId || this.wabaId !== expectedWabaId) throw new Error('Party RSVP Flow account mismatch.');
    return {
      create: (name: string) => flowAssets.createFlowAsset(this.accessToken, expectedWabaId, name, ['OTHER'], partyRsvpFormsEnabled),
      upload: (id: string, json: Record<string, unknown>) => flowAssets.uploadFlowJson(this.accessToken, id, json, partyRsvpFormsEnabled),
      publish: (id: string) => flowAssets.publishFlow(this.accessToken, id, partyRsvpFormsEnabled),
      status: (id: string) => flowAssets.getFlowStatus(this.accessToken, id, partyRsvpFormsEnabled),
    };
  }

  // ── Send Text Message ──

  async sendText(message: CloudTextMessage): Promise<{ messageId: string }> {
    const response = await this.callApi(`/${this.phoneNumberId}/messages`, {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: message.to,
      type: 'text',
      text: { preview_url: false, body: message.text },
    });
    return { messageId: response.messages[0].id };
  }

  // ── Send Template Message ──

  async sendTemplate(message: CloudTemplateMessage): Promise<{ messageId: string }> {
    const response = await this.callApi(`/${this.phoneNumberId}/messages`, {
      messaging_product: 'whatsapp',
      to: message.to,
      type: 'template',
      template: {
        name: message.templateName,
        language: { code: message.languageCode || 'en_US' },
        components: message.components || [],
      },
    });
    return { messageId: response.messages[0].id };
  }

  // ── Send Authentication Template (OTP) ──

  /**
   * Send a WhatsApp AUTHENTICATION template with a COPY_CODE OTP button.
   *
   * Uses the approved waaiio_login_otp template. Does NOT use sendText —
   * authentication templates can be delivered without a 24-hour customer
   * service window.
   *
   * The code is provided to both the BODY {{1}} parameter and the
   * COPY_CODE button URL suffix parameter.
   */
  async sendAuthenticationTemplate(opts: {
    to: string;
    templateName: string;
    languageCode: string;
    code: string;
  }): Promise<{ messageId: string }> {
    if (!opts.to) throw new Error('Recipient is required');
    if (!opts.templateName) throw new Error('Template name is required');
    if (!opts.languageCode) throw new Error('Language code is required');
    if (!/^\d{6}$/.test(opts.code)) throw new Error('OTP code must be exactly 6 digits');

    const response = await this.callApi(`/${this.phoneNumberId}/messages`, {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: opts.to,
      type: 'template',
      template: {
        name: opts.templateName,
        language: { code: opts.languageCode },
        components: [
          {
            type: 'body',
            parameters: [{ type: 'text', text: opts.code }],
          },
          {
            type: 'button',
            sub_type: 'url',
            index: '0',
            parameters: [{ type: 'text', text: opts.code }],
          },
        ],
      },
    });

    if (!response.messages?.[0]?.id) {
      throw new Error('Meta API did not return a message ID');
    }

    return { messageId: response.messages[0].id };
  }

  // ── Send Interactive List ──

  async sendList(message: CloudInteractiveListMessage): Promise<{ messageId: string }> {
    // Enforce Meta WhatsApp API limits to prevent #131009 parameter errors
    // Backstop only: Meta also caps rows at 10 in total across sections and
    // requires unique row ids. Callers must page their lists (see
    // lib/bot/flows/shared/list-pages.ts); anything cut here is logged loudly.
    let rowBudget = 10;
    const seenIds = new Set<string>();
    const safeSections = message.sections.slice(0, 10).map(section => {
      const rows = section.rows.slice(0, 10).filter(row => {
        if (seenIds.has(row.id) || rowBudget <= 0) return false;
        seenIds.add(row.id);
        rowBudget--;
        return true;
      });
      return {
        ...section,
        rows: rows.map(row => ({
          ...row,
          title: row.title.slice(0, 24),
          description: row.description ? row.description.slice(0, 72) : undefined,
        })),
      };
    }).filter(section => section.rows.length > 0);
    const totalRows = message.sections.reduce((n, s) => n + s.rows.length, 0);
    const droppedRows = totalRows - safeSections.reduce((n, s) => n + s.rows.length, 0);
    if (droppedRows > 0) {
      logger.error('[META-CLOUD] sendList over WhatsApp list limits; rows dropped — caller must page this list', {
        sections: message.sections.length,
        totalRows,
        droppedRows,
      });
    }

    const interactive: Record<string, unknown> = {
      type: 'list',
      body: { text: message.bodyText.slice(0, 1024) },
      action: {
        button: message.buttonText.slice(0, 20),
        sections: safeSections,
      },
    };
    if (message.headerText) interactive.header = { type: 'text', text: message.headerText };
    if (message.footerText) interactive.footer = { text: message.footerText };

    const response = await this.callApi(`/${this.phoneNumberId}/messages`, {
      messaging_product: 'whatsapp',
      to: message.to,
      type: 'interactive',
      interactive,
    });
    return { messageId: response.messages[0].id };
  }

  // ── Send Interactive Buttons ──

  async sendButtons(message: CloudInteractiveButtonMessage): Promise<{ messageId: string }> {
    const interactive: Record<string, unknown> = {
      type: 'button',
      body: { text: message.bodyText },
      action: {
        buttons: message.buttons.map((b) => ({
          type: 'reply',
          reply: { id: b.id, title: b.title },
        })),
      },
    };
    if (message.footerText) interactive.footer = { text: message.footerText };

    const response = await this.callApi(`/${this.phoneNumberId}/messages`, {
      messaging_product: 'whatsapp',
      to: message.to,
      type: 'interactive',
      interactive,
    });
    return { messageId: response.messages[0].id };
  }

  // ── Send Audio Message ──

  async sendAudio(message: { to: string; audioUrl: string }): Promise<{ messageId: string }> {
    const response = await this.callApi(`/${this.phoneNumberId}/messages`, {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: message.to,
      type: 'audio',
      audio: {
        link: message.audioUrl,
      },
    });
    return { messageId: response.messages[0].id };
  }

  // ── Send Image Message ──

  async sendImage(message: CloudImageMessage): Promise<{ messageId: string }> {
    // #1070: upload first so the image is not fetched by Meta after later messages.
    const mediaId = message.mediaId || await this.tryUploadFromUrl(message.imageUrl, 'image', 'image');
    const response = await this.callApi(`/${this.phoneNumberId}/messages`, {
      messaging_product: 'whatsapp',
      to: message.to,
      type: 'image',
      image: {
        ...(mediaId ? { id: mediaId } : { link: message.imageUrl }),
        caption: message.caption || undefined,
      },
    });
    return { messageId: response.messages[0].id };
  }

  // ── Send Document Message ──

  async sendDocument(message: CloudDocumentMessage, recheckBeforeMessage?: () => Promise<void>): Promise<{ messageId: string }> {
    const mediaId = message.mediaId || await this.tryUploadFromUrl(message.documentUrl, 'document', message.filename);
    // Pinned invoice sends recheck their current recipient and window after attachment preparation as well.
    if (recheckBeforeMessage) await recheckBeforeMessage();
    const response = await this.callApi(`/${this.phoneNumberId}/messages`, {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: message.to,
      type: 'document',
      document: {
        ...(mediaId ? { id: mediaId } : { link: message.documentUrl }),
        filename: message.filename,
        caption: message.caption || undefined,
      },
    });
    return { messageId: response.messages[0].id };
  }

  // ── Upload Media ──

  /** Upload a file to this phone number's WhatsApp media store; returns the media id. */
  async uploadMedia(
    file: { data: Uint8Array<ArrayBuffer>; mimeType: string; filename: string },
    signal?: AbortSignal,
  ): Promise<string> {
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('type', file.mimeType);
    form.append('file', new Blob([file.data], { type: file.mimeType }), file.filename);
    const res = await fetch(`${this.baseUrl}/${this.phoneNumberId}/media`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.accessToken}` },
      body: form,
      signal: signal ?? AbortSignal.timeout(MEDIA_UPLOAD_BUDGET_MS),
    });
    if (!res.ok) {
      const errorData = await res.json().catch(() => ({}));
      throw new MetaApiError(errorData?.error?.message || `Media upload error: ${res.status}`, res.status, errorData?.error?.code, errorData?.error?.error_subcode);
    }
    const body = await res.json().catch(() => ({}));
    if (!body?.id) throw new Error('Meta media upload returned no id');
    return String(body.id);
  }

  /**
   * #1070: fetch an allowlisted URL (this app or our Supabase Storage) and upload it.
   * Returns null for anything else or on any failure, so the caller sends by link.
   * Never fetches a non-allowlisted URL. Never throws.
   */
  private async tryUploadFromUrl(url: string, kind: UploadMediaKind, filename: string): Promise<string | null> {
    if (this.mediaUploadDisabled || !isUploadSourceAllowed(url)) return null;
    const sliceMs = nextUploadSliceMs(this.mediaUploadSpentMs);
    if (sliceMs === 0) return null;
    const signal = AbortSignal.timeout(sliceMs);
    const started = Date.now();
    try {
      const source = await fetchUploadSource(url, kind, signal);
      if (!source) {
        logger.info(`[META-MEDIA] ${kind} not uploadable; sending by link`);
        return null;
      }
      const uploadName = kind === 'image' ? (source.mimeType === 'image/png' ? 'image.png' : 'image.jpg') : filename;
      return await this.uploadMedia({ ...source, filename: uploadName }, signal);
    } catch (err) {
      const name = (err as Error)?.name;
      if (name === 'TimeoutError' || name === 'AbortError') this.mediaUploadDisabled = true;
      logger.warn(`[META-MEDIA] ${kind} upload failed (${name || 'error'}); sending by link`);
      return null;
    } finally {
      this.mediaUploadSpentMs += Date.now() - started;
    }
  }

  // ── Mark Message as Read ──

  async markAsRead(messageId: string): Promise<void> {
    await this.callApi(`/${this.phoneNumberId}/messages`, {
      messaging_product: 'whatsapp',
      status: 'read',
      message_id: messageId,
    });
  }


  // ── Get Phone Number Info ──

  async getPhoneNumberInfo(): Promise<{
    verified_name: string;
    display_phone_number: string;
    quality_rating: string;
    messaging_limit: string;
    platform_type?: string;
  }> {
    const res = await fetch(
      `${this.baseUrl}/${this.phoneNumberId}?fields=verified_name,display_phone_number,quality_rating,platform_type,messaging_limit_tier`,
      { headers: { Authorization: `Bearer ${this.accessToken}` }, signal: AbortSignal.timeout(8000) }
    );
    if (!res.ok) throw new Error(`Failed to get phone info: ${res.status}`);
    return res.json();
  }

  // ── Get WABA Info ──

  async getWabaInfo(): Promise<{
    id: string;
    name: string;
    currency: string;
    message_template_namespace: string;
  }> {
    const res = await fetch(
      `${this.baseUrl}/${this.wabaId}?fields=id,name,currency,message_template_namespace`,
      { headers: { Authorization: `Bearer ${this.accessToken}` }, signal: AbortSignal.timeout(8000) }
    );
    if (!res.ok) throw new Error(`Failed to get WABA info: ${res.status}`);
    return res.json();
  }

  // ── Exchange short-lived token for long-lived token ──

  static async exchangeToken(shortLivedToken: string): Promise<{
    access_token: string;
    token_type: string;
    expires_in: number;
  }> {
    const appId = process.env.NEXT_PUBLIC_META_APP_ID || process.env.META_APP_ID || '';
    const appSecret = process.env.META_APP_SECRET || '';
    const res = await fetch(
      `https://graph.facebook.com/${process.env.META_GRAPH_API_VERSION || 'v22.0'}/oauth/access_token?grant_type=fb_exchange_token&client_id=${appId}&client_secret=${appSecret}&fb_exchange_token=${shortLivedToken}`,
      { signal: AbortSignal.timeout(8000) }
    );
    if (!res.ok) throw new Error(`Token exchange failed: ${res.status}`);
    return res.json();
  }

  // ── Get shared WABA phone numbers ──

  async getPhoneNumbers(): Promise<Array<{
    id: string;
    verified_name: string;
    display_phone_number: string;
    quality_rating: string;
  }>> {
    const res = await fetch(
      `${this.baseUrl}/${this.wabaId}/phone_numbers?fields=id,verified_name,display_phone_number,quality_rating`,
      { headers: { Authorization: `Bearer ${this.accessToken}` }, signal: AbortSignal.timeout(8000) }
    );
    if (!res.ok) throw new Error(`Failed to get phone numbers: ${res.status}`);
    const data = await res.json();
    return data.data;
  }

  // ── Register a phone number for Cloud API ──

  /** Meta's register step can take well over 8 seconds (S9: an 8 s wait cut off a connect at 8.1 s), so it gets
   * its own longer wait. Only the own-number connect calls this. */
  static readonly REGISTER_WAIT_MS = 60_000;

  async registerPhoneNumber(pin: string): Promise<{ success: boolean }> {
    const res = await fetch(
      `${this.baseUrl}/${this.phoneNumberId}/register`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          pin,
        }),
        signal: AbortSignal.timeout(MetaCloudService.REGISTER_WAIT_MS),
      }
    );
    if (!res.ok) {
      // Keep Meta's code (a wrong PIN is told apart from a limit), never its text.
      const meta = (await res.json().catch(() => null))?.error;
      throw new MetaApiError(`Failed to register phone: ${res.status}`, res.status, meta?.code, meta?.error_subcode);
    }
    return res.json();
  }

  // ── React to a Message ──

  async sendReaction(message: { to: string; messageId: string; emoji: string }): Promise<{ messageId: string }> {
    const response = await this.callApi(`/${this.phoneNumberId}/messages`, {
      messaging_product: 'whatsapp',
      to: message.to,
      type: 'reaction',
      reaction: {
        message_id: message.messageId,
        emoji: message.emoji,
      },
    });
    return { messageId: response.messages[0].id };
  }

  // ── Send Location ──

  async sendLocation(message: {
    to: string;
    latitude: number;
    longitude: number;
    name?: string;
    address?: string;
  }): Promise<{ messageId: string }> {
    const response = await this.callApi(`/${this.phoneNumberId}/messages`, {
      messaging_product: 'whatsapp',
      to: message.to,
      type: 'location',
      location: {
        latitude: message.latitude,
        longitude: message.longitude,
        name: message.name || undefined,
        address: message.address || undefined,
      },
    });
    return { messageId: response.messages[0].id };
  }

  // ── Set Business Profile ──

  async setBusinessProfile(profile: {
    about?: string;
    address?: string;
    description?: string;
    email?: string;
    websites?: string[];
    vertical?: string;
  }): Promise<boolean> {
    const res = await fetch(`${this.baseUrl}/${this.phoneNumberId}/whatsapp_business_profile`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        ...profile,
      }),
      signal: AbortSignal.timeout(8000),
    });
    return res.ok;
  }

  // ── Get Business Profile ──

  async getBusinessProfile(): Promise<Record<string, unknown> | null> {
    const res = await fetch(
      `${this.baseUrl}/${this.phoneNumberId}/whatsapp_business_profile?fields=about,address,description,email,websites,vertical,profile_picture_url`,
      { headers: { Authorization: `Bearer ${this.accessToken}` }, signal: AbortSignal.timeout(8000) }
    );
    if (!res.ok) return null;
    const data = await res.json();
    return data.data?.[0] || null;
  }

  // ── Send WhatsApp Flow ──

  async sendFlow(message: {
    to: string;
    bodyText: string;
    flowId: string;
    flowCta: string;
    screen: string;
    flowToken?: string;
    data?: Record<string, unknown>;
  }): Promise<{ messageId: string }> {
    const payload: Record<string, unknown> = {
      flow_message_version: '3',
      flow_id: message.flowId,
      flow_cta: message.flowCta,
      flow_action: 'navigate',
      flow_action_payload: {
        screen: message.screen,
        // Meta requires optional screen data to be non-empty when supplied.
        ...(message.data && Object.keys(message.data).length > 0 ? { data: message.data } : {}),
      },
    };
    if (message.flowToken) {
      payload.flow_token = message.flowToken;
    }
    const response = await this.callApi(`/${this.phoneNumberId}/messages`, {
      messaging_product: 'whatsapp',
      to: message.to,
      type: 'interactive',
      interactive: {
        type: 'flow',
        body: { text: message.bodyText },
        action: {
          name: 'flow',
          parameters: payload,
        },
      },
    });
    return { messageId: response.messages[0].id };
  }

  // ── WhatsApp Catalog / Commerce ──

  /**
   * Send a single product message from a catalog.
   */
  async sendProduct(message: {
    to: string;
    catalogId: string;
    productId: string;
    body?: string;
    footer?: string;
  }): Promise<{ messageId: string }> {
    const response = await this.callApi(`/${this.phoneNumberId}/messages`, {
      messaging_product: 'whatsapp',
      to: message.to,
      type: 'interactive',
      interactive: {
        type: 'product',
        body: message.body ? { text: message.body } : undefined,
        footer: message.footer ? { text: message.footer } : undefined,
        action: {
          catalog_id: message.catalogId,
          product_retailer_id: message.productId,
        },
      },
    });
    return { messageId: response.messages[0].id };
  }

  /**
   * Send a multi-product message (product list) from a catalog.
   * Sections group products by category.
   */
  async sendProductList(message: {
    to: string;
    catalogId: string;
    headerText: string;
    bodyText: string;
    footerText?: string;
    sections: Array<{
      title: string;
      productIds: string[];
    }>;
  }): Promise<{ messageId: string }> {
    const response = await this.callApi(`/${this.phoneNumberId}/messages`, {
      messaging_product: 'whatsapp',
      to: message.to,
      type: 'interactive',
      interactive: {
        type: 'product_list',
        header: { type: 'text', text: message.headerText },
        body: { text: message.bodyText },
        footer: message.footerText ? { text: message.footerText } : undefined,
        action: {
          catalog_id: message.catalogId,
          sections: message.sections.map(s => ({
            title: s.title,
            product_items: s.productIds.map(id => ({ product_retailer_id: id })),
          })),
        },
      },
    });
    return { messageId: response.messages[0].id };
  }

  // ── Message Template Management ──

  async getTemplates(params?: {
    limit?: number;
    after?: string;
    fields?: string;
    signal?: AbortSignal;
  }): Promise<{
    data: MessageTemplate[];
    paging?: { cursors: { after: string }; next?: string };
  }> {
    const fields = params?.fields || 'id,name,status,category,language,components,quality_score';
    let url = `${this.baseUrl}/${this.wabaId}/message_templates?fields=${fields}&limit=${params?.limit || 100}`;
    if (params?.after) url += `&after=${encodeURIComponent(params.after)}`;
    const timeout = AbortSignal.timeout(8000);
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${this.accessToken}` },
      signal: params?.signal ? AbortSignal.any([params.signal, timeout]) : timeout,
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err?.error?.message || `Failed to get templates: ${res.status}`);
    }
    return res.json();
  }

  /** Read-only provider ownership evidence relative to an internally pinned platform portfolio. */
  async getClientWhatsAppBusinessAccounts(businessId: string, params: { after?: string; signal: AbortSignal }): Promise<unknown> {
    if (!/^[1-9]\d{0,63}$/.test(businessId)) throw new Error('Invalid portfolio');
    const query = new URLSearchParams({ fields: 'id,ownership_type', limit: '100' });
    if (params.after) query.set('after', params.after);
    params.signal.throwIfAborted();
    const res = await fetch(`${this.baseUrl}/${businessId}/client_whatsapp_business_accounts?${query}`, {
      headers: { Authorization: `Bearer ${this.accessToken}` },
      signal: AbortSignal.any([params.signal, AbortSignal.timeout(8000)]),
    });
    if (!res.ok) throw new Error('Account ownership could not be verified');
    return res.json();
  }

  async createTemplate(template: CreateTemplateInput, options?: { signal: AbortSignal; safeErrors: true }): Promise<{ id: string; status: string; category: string }> {
    options?.signal.throwIfAborted();
    const res = await fetch(`${this.baseUrl}/${this.wabaId}/message_templates`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(template),
      signal: options ? AbortSignal.any([options.signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      if (options?.safeErrors) {
        throw new TemplateCreateError(res.status, boundedCode(err?.error?.code), boundedCode(err?.error?.error_subcode));
      }
      throw new Error(err?.error?.message || `Failed to create template: ${res.status}`);
    }
    return res.json();
  }

  async deleteTemplate(name: string): Promise<{ success: boolean }> {
    const res = await fetch(
      `${this.baseUrl}/${this.wabaId}/message_templates?name=${encodeURIComponent(name)}`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${this.accessToken}` },
        signal: AbortSignal.timeout(8000),
      }
    );
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err?.error?.message || `Failed to delete template: ${res.status}`);
    }
    return res.json();
  }

  // ── Download Media (audio, images, documents) ──

  /** Download media from Meta API using the decrypted access token. Returns the binary buffer and MIME type. */
  async downloadMedia(mediaId: string): Promise<{ buffer: Buffer; mimeType: string } | null> {
    try {
      // Step 1: Get the media URL
      const urlRes = await fetch(
        `${this.baseUrl}/${mediaId}`,
        { headers: { Authorization: `Bearer ${this.accessToken}` }, signal: AbortSignal.timeout(8000) }
      );
      if (!urlRes.ok) return null;
      const { url } = await urlRes.json();
      if (!url) return null;

      // Step 2: Download the actual media binary
      const mediaRes = await fetch(url, {
        headers: { Authorization: `Bearer ${this.accessToken}` },
        signal: AbortSignal.timeout(30000),
      });
      if (!mediaRes.ok) return null;

      const buffer = Buffer.from(await mediaRes.arrayBuffer());
      const mimeType = mediaRes.headers.get('content-type') || 'application/octet-stream';
      return { buffer, mimeType };
    } catch {
      return null;
    }
  }

  /**
   * Download a customer's photo/document only when it is no bigger than
   * `maxBytes` (#1085). Meta's own file_size is checked before downloading,
   * then the declared length and the bytes actually read, so an oversized
   * file is never held in memory. Never throws.
   */
  async downloadMediaWithin(mediaId: string, maxBytes: number, budgetMs = Infinity): Promise<
    { ok: true; buffer: Buffer; mimeType: string } | { ok: false; reason: 'too_large' | 'unavailable' }
  > {
    try {
      const deadline = Date.now() + budgetMs;
      const remaining = () => Math.floor(deadline - Date.now());
      if (remaining() <= 0) return { ok: false, reason: 'unavailable' };
      const infoRes = await fetch(`${this.baseUrl}/${encodeURIComponent(mediaId)}`, {
        headers: { Authorization: `Bearer ${this.accessToken}` }, signal: AbortSignal.timeout(Math.min(8000, remaining())),
      });
      if (!infoRes.ok) return { ok: false, reason: 'unavailable' };
      const info = await infoRes.json() as { url?: string; file_size?: number; mime_type?: string };
      if (!info.url) return { ok: false, reason: 'unavailable' };
      if (typeof info.file_size === 'number' && info.file_size > maxBytes) return { ok: false, reason: 'too_large' };
      if (remaining() <= 0) return { ok: false, reason: 'unavailable' };
      const mediaRes = await fetch(info.url, { headers: { Authorization: `Bearer ${this.accessToken}` }, signal: AbortSignal.timeout(Math.min(20000, remaining())) });
      if (!mediaRes.ok || !mediaRes.body) return { ok: false, reason: 'unavailable' };
      if (Number(mediaRes.headers.get('content-length') ?? 0) > maxBytes) { await mediaRes.body.cancel(); return { ok: false, reason: 'too_large' }; }
      const reader = mediaRes.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) { await reader.cancel(); return { ok: false, reason: 'too_large' }; }
        chunks.push(value);
      }
      return { ok: true, buffer: Buffer.concat(chunks), mimeType: info.mime_type || mediaRes.headers.get('content-type') || 'application/octet-stream' };
    } catch {
      return { ok: false, reason: 'unavailable' };
    }
  }

  // ── Private: API Call Helper ──

  private async callApi(endpoint: string, body: Record<string, unknown>): Promise<CloudApiResponse> {
    // #1665 S2: staging-only capture of sends to the reserved fictional range; off unless all
    // three conditions hold (lib/bot-capture/capture-switch.ts). Never reached for real numbers.
    captureTripwire();
    if (shouldCapture(endpoint, body)) return captureSend(this.phoneNumberId, body);
    const t0 = Date.now();
    const res = await fetch(`${this.baseUrl}${endpoint}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    const metaMs = Date.now() - t0;
    if (metaMs > 500) {
      logger.warn(`[META-SEND-PERF] slow_ms=${metaMs} endpoint=${endpoint.split('/').pop()}`);
    }

    if (!res.ok) {
      const errorData = await res.json().catch(() => ({}));
      const errorMessage = errorData?.error?.message || `Cloud API error: ${res.status}`;
      throw new MetaApiError(errorMessage, res.status, errorData?.error?.code, errorData?.error?.error_subcode);
    }

    return res.json();
  }
}
