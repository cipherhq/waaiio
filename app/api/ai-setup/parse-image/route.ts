import { NextResponse, type NextRequest } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import Anthropic from '@anthropic-ai/sdk';
import { rateLimitResponseAsync } from '@/lib/rate-limit';
import { logger } from '@/lib/logger';
import { admitAceRequest, finishAceRequest, releaseAceRequest, providerFailure, UNAVAILABLE_MESSAGE, type AceFailure, type AceTokens } from '@/lib/ace/admission';
import { aceMonthlyLimit, readAceDraftsSettings } from '@/lib/ace/settings';
import { validateFileSignature } from '@/lib/security/validate-file';
import { sanitizeImage } from '@/lib/security/sanitize-image';
import {
  ACE_IMAGE_ALLOWED_MIME,
  ACE_IMAGE_MAX_EDGE,
  ACE_IMAGE_MAX_UPLOAD_BYTES,
  ACE_IMAGE_MODEL,
  buildAceImagePrompt,
  extractJsonObject,
  isAceImageMode,
  normalizeAceImageItems,
  type AceImageMode,
} from '@/lib/ai-setup/image-catalog';
import { MENU_BUSINESS_COLUMNS, menuDay, menuPhotoDailyLimit } from '@/lib/products/weekly-menu';

// Sonnet vision calls on a full menu can take tens of seconds.
export const maxDuration = 60;

let client: Anthropic | null = null;
function getClient(): Anthropic {
  // One attempt, bounded so it finishes inside maxDuration (the SDK timeout is per attempt).
  if (!client) client = new Anthropic({ timeout: 55_000, maxRetries: 0 });
  return client;
}

/**
 * Ace image reading. Returns a PROPOSAL only — nothing is written here except
 * the Ace usage counter. The owner reviews and confirms via /api/ai-setup/apply.
 *
 * Order: auth → owner check → rate limit (business+user) →
 * real-bytes validation → re-encode → atomic quota admission → Sonnet → strict output
 * validation.
 *
 * Owner decision: each image counts toward the Ace allowance. A checked image
 * is counted before the model call, whether or not Ace finds any items.
 * weekly_menu mode (Owner decision 2026-11-23) counts against its own daily
 * menu photo limit instead (Free 1, Pro 5, Premium 10 per business-local day).
 */
export async function POST(request: NextRequest) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return NextResponse.json({ error: 'Invalid upload' }, { status: 400 });
  }

  const file = formData.get('file');
  const businessId = formData.get('business_id');
  const rawMode = formData.get('mode') ?? 'menu';

  if (!file || typeof file === 'string' || typeof businessId !== 'string' || !businessId) {
    return NextResponse.json({ error: 'Missing file or business_id' }, { status: 400 });
  }
  if (!isAceImageMode(rawMode)) {
    return NextResponse.json({ error: 'Invalid mode' }, { status: 400 });
  }
  const mode: AceImageMode = rawMode;
  const weekly = mode === 'weekly_menu';

  // Verify ownership BEFORE consuming any rate-limit or quota budget
  const { data: biz } = await supabase
    .from('businesses')
    .select(MENU_BUSINESS_COLUMNS)
    .eq('id', businessId)
    .eq('owner_id', user.id)
    .maybeSingle();
  if (!biz) return NextResponse.json({ error: 'Business not found' }, { status: 404 });

  // Rate limit: 10 image reads per business per user per hour
  const rateLimited = await rateLimitResponseAsync(`ai-parse:${businessId}:${user.id}`, 10, 3600_000);
  if (rateLimited) return rateLimited;

  // Validate the real bytes — file.type is client-supplied
  if (!ACE_IMAGE_ALLOWED_MIME.includes(file.type)) {
    return NextResponse.json({ error: 'Only JPEG, PNG, WebP, and GIF images are allowed' }, { status: 400 });
  }
  if (file.size > ACE_IMAGE_MAX_UPLOAD_BYTES) {
    return NextResponse.json({ error: 'Image must be under 4MB' }, { status: 400 });
  }
  const buffer = Buffer.from(await file.arrayBuffer());
  if (!validateFileSignature(buffer, file.type)) {
    return NextResponse.json({ error: 'File content does not match its type. Please upload a real photo.' }, { status: 400 });
  }

  // Re-encode to a clean JPEG (strips metadata/payloads, bounds dimensions)
  let jpegBase64: string;
  try {
    const sanitized = await sanitizeImage(buffer, {
      maxWidth: ACE_IMAGE_MAX_EDGE,
      maxHeight: ACE_IMAGE_MAX_EDGE,
      format: 'jpeg',
      quality: 85,
      // JPEG has no transparency: transparent areas become white, not black.
      flattenBackground: '#ffffff',
    });
    jpegBase64 = sanitized.buffer.toString('base64');
  } catch {
    return NextResponse.json({ error: 'That file is not a readable image. Please try another photo.' }, { status: 400 });
  }

  // weekly_menu: one atomic count-or-refuse against today's menu photo limit
  // (every checked menu photo counts, as before).
  // Other modes: the shared monthly Ace allowance (#1641 S3/S3a). The admission
  // counts the read and creates its usage-log row; a failed read (provider
  // error, timeout, or a reply that cannot be read) is given back (Owner Q6-B).
  // ai_usage is written with the service client (service-role only). If the
  // count cannot be saved, the image is not read, so no image goes uncounted.
  let extra: { reads_left?: number } = {};
  const service = createServiceClient();
  let aceLogId: string | null = null;
  const settle = async (failure: AceFailure | null, tokens: AceTokens) => {
    if (!aceLogId) return;
    if (failure) await releaseAceRequest(service, aceLogId, businessId, failure, tokens);
    else await finishAceRequest(service, aceLogId, businessId, tokens);
  };
  if (weekly) {
    const limit = menuPhotoDailyLimit(biz);
    const { data: used, error: countError } = await createServiceClient().rpc('consume_menu_photo_read', {
      p_business_id: businessId,
      p_read_date: menuDay(biz).date,
      p_daily_limit: limit,
    });
    if (countError) {
      logger.error('[AI-SETUP] Menu read count error:', countError.message);
      return NextResponse.json({ error: 'Ace is unavailable right now. Please try again in a moment.' }, { status: 503 });
    }
    if (used === null || used === undefined) {
      return NextResponse.json({
        error: `You have used today's ${limit} menu read${limit === 1 ? '' : 's'}. You can upload again tomorrow.`,
        reads_left: 0,
      }, { status: 403 });
    }
    extra = { reads_left: Math.max(0, limit - Number(used)) };
  } else {
    const limit = aceMonthlyLimit(await readAceDraftsSettings(), biz.subscription_tier);
    const admission = await admitAceRequest(service, businessId, limit, 'photo_reader', ACE_IMAGE_MODEL);
    if (admission.status !== 'admitted') {
      return admission.status === 'limit'
        ? NextResponse.json({ error: `Monthly ace setup limit reached (${limit}). Upgrade for more.` }, { status: 403 })
        : NextResponse.json({ error: UNAVAILABLE_MESSAGE }, { status: 503 });
    }
    aceLogId = admission.logId;
  }

  let text: string;
  let truncated = false;
  let tokens: AceTokens = { input: null, output: null };
  try {
    // No tools: the model can only return text, which is validated below.
    const response = await getClient().messages.create({
      model: ACE_IMAGE_MODEL,
      max_tokens: 8000,
      system: buildAceImagePrompt(mode, biz.country_code),
      messages: [{
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: jpegBase64 } },
          { type: 'text', text: mode === 'product_photo'
            ? 'Suggest catalog details for the product in this photo. Respond with JSON only.'
            : weekly
              ? 'Extract this week\'s menu items and their days from this image. Respond with JSON only.'
              : 'Extract the catalog items from this image. Respond with JSON only.' },
        ],
      }],
    });
    const textBlock = response.content.find((b) => b.type === 'text');
    text = textBlock && textBlock.type === 'text' ? textBlock.text : '';
    truncated = response.stop_reason === 'max_tokens';
    tokens = { input: response.usage?.input_tokens ?? null, output: response.usage?.output_tokens ?? null };
  } catch (error) {
    logger.error('[AI-SETUP] Image parse error:', (error as Error).message);
    await settle(providerFailure(error), tokens);
    return NextResponse.json({ error: 'Ace could not read that image right now. Please try again.' }, { status: 502 });
  }

  if (truncated) {
    await settle('invalid', tokens);
    return NextResponse.json({
      items: [],
      mode,
      ...extra,
      message: 'This menu is too long for one photo. Take separate photos of each page or section and upload them one at a time.',
    });
  }

  const parsed = extractJsonObject(text);
  // A reply with no readable JSON is a failed read; a readable reply counts even when it finds nothing.
  await settle(parsed === null || parsed === undefined ? 'invalid' : null, tokens);
  const items = normalizeAceImageItems(parsed, mode);

  if (items.length === 0) {
    return NextResponse.json({
      items: [],
      mode,
      ...extra,
      message: mode === 'product_photo'
        ? 'Ace could not recognise a product in that photo. Try a clearer photo, or add the product manually.'
        : 'Could not read the image clearly. Try uploading a clearer photo with visible text and prices, or add items manually.',
    });
  }

  return NextResponse.json({ items, mode, ...extra });
}
