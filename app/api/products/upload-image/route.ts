import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';
import { PRODUCT_IMAGE_TYPES, prepareProductImage, storeProductImage } from '@/lib/products/import-image';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';

export async function POST(request: NextRequest) {
  const limit = await rateLimitResponseAsync(getRateLimitKey(request, 'upload-products'), 15, 60_000);
  if (limit) return limit;

  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const formData = await request.formData();
  const file = formData.get('file') as File | null;
  const businessId = formData.get('business_id') as string | null;

  if (!file || !businessId) {
    return NextResponse.json(
      { error: 'Missing required fields: file, business_id' },
      { status: 400 },
    );
  }

  // Verify user owns the business
  const { data: biz } = await supabase
    .from('businesses')
    .select('id')
    .eq('id', businessId)
    .eq('owner_id', user.id)
    .maybeSingle();

  if (!biz) {
    return NextResponse.json({ error: 'Business not found or unauthorized' }, { status: 403 });
  }

  // Validate file type (include common MIME variants)
  const allowed = PRODUCT_IMAGE_TYPES;
  if (!allowed.includes(file.type)) {
    return NextResponse.json({ error: `File type "${file.type}" not supported. Use JPEG, PNG, WebP, GIF, or HEIC.` }, { status: 400 });
  }

  // Validate file size (5MB max)
  if (file.size > 5 * 1024 * 1024) {
    return NextResponse.json({ error: 'Image must be under 5MB' }, { status: 400 });
  }

  let clean: Awaited<ReturnType<typeof prepareProductImage>>;
  try { clean = await prepareProductImage(Buffer.from(await file.arrayBuffer()), file.type); }
  catch (error) { return NextResponse.json({ error: error instanceof Error ? error.message : 'File is not a valid image. Upload rejected.' }, { status: 400 }); }
  // Storage authority remains behind the original merchant ownership check.
  const path = `${businessId}/products/${Date.now()}.${clean.ext}`;
  try {
    const url = await storeProductImage(createServiceClient(), path, clean.buffer, clean.contentType);
    return NextResponse.json({ success: true, url });
  } catch (error) {
    logger.withContext({ op: 'product-upload.storage', ...safeLogErrorContext(error) }).error('[PRODUCT-UPLOAD] Storage error');
    return NextResponse.json({ error: 'Upload failed. Please try again.' }, { status: 500 });
  }
}
