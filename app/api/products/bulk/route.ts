import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { productCoreError } from '@/lib/products/import-validation';
import { CSV_SIZE_ERROR, CSV_WEIGHT_ERROR, isPackageSize, isWeightGrams } from '@/lib/products/package';
import { allocateProductSlugs } from '@/lib/shop/product-slug';

interface BulkProduct {
  name: string;
  price: number;
  description?: string;
  category?: string;
  stock_quantity?: number;
  /** M614: small | medium | large; omitted when the CSV has no size */
  package_size?: string | null;
  /** M614: one item in grams (100-1,000,000); omitted when the CSV has no weight */
  weight_grams?: number | null;
}

export async function POST(request: NextRequest) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { business_id, products } = await request.json() as {
    business_id: string;
    products: BulkProduct[];
  };

  if (!business_id || !products || !Array.isArray(products)) {
    return NextResponse.json({ error: 'Missing business_id or products array' }, { status: 400 });
  }

  if (products.length > 500) {
    return NextResponse.json({ error: 'Maximum 500 products per request' }, { status: 400 });
  }

  // Verify ownership
  const { data: biz } = await supabase
    .from('businesses')
    .select('id')
    .eq('id', business_id)
    .eq('owner_id', user.id)
    .maybeSingle();

  if (!biz) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
  }

  // Validate and clean products
  const valid: Record<string, unknown>[] = [];
  const errors: { row: number; reason: string }[] = [];

  // Get current max sort_order
  const { data: lastProduct } = await supabase
    .from('products')
    .select('sort_order')
    .eq('business_id', business_id)
    .order('sort_order', { ascending: false })
    .limit(1)
    .maybeSingle();

  let sortOrder = (lastProduct?.sort_order ?? -1) + 1;

  for (let i = 0; i < products.length; i++) {
    const p = products[i];
    const coreError = productCoreError(p);
    if (coreError) { errors.push({ row: i + 1, reason: coreError }); continue; }
    const price = Number(p.price);
    // M614: each row is checked before any insert, so one bad value never fails a batch of 50.
    if (p.package_size != null && !isPackageSize(p.package_size)) {
      errors.push({ row: i + 1, reason: CSV_SIZE_ERROR });
      continue;
    }
    if (p.weight_grams != null && !isWeightGrams(p.weight_grams)) {
      errors.push({ row: i + 1, reason: CSV_WEIGHT_ERROR });
      continue;
    }

    valid.push({
      business_id,
      name: p.name.trim(),
      price,
      description: p.description?.trim() || null,
      category: p.category?.trim() || null,
      stock_quantity: p.stock_quantity != null ? Number(p.stock_quantity) : null,
      is_active: true,
      sort_order: sortOrder++,
      // M614: only when the CSV gave them, so a file without the new columns inserts exactly as before
      ...(p.package_size != null ? { package_size: p.package_size } : {}),
      ...(p.weight_grams != null ? { weight_grams: p.weight_grams } : {}),
    });
  }

  if (valid.length === 0) {
    return NextResponse.json({ error: 'No valid products to import', errors }, { status: 400 });
  }

  // #1550: a stable per-shop slug for each imported product, deduped across the whole import and
  // against what the shop already has (web shop URL /s/<store>/<slug>).
  let toInsert: Array<{ name: string } & Record<string, unknown>>;
  try {
    toInsert = await allocateProductSlugs(supabase, business_id, valid as Array<{ name: string } & Record<string, unknown>>);
  } catch {
    return NextResponse.json({ error: 'Could not prepare products for import. Please try again.', errors }, { status: 500 });
  }

  // Insert in batches of 50
  let inserted = 0;
  for (let i = 0; i < toInsert.length; i += 50) {
    const batch = toInsert.slice(i, i + 50);
    const { error } = await supabase.from('products').insert(batch);
    if (!error) {
      inserted += batch.length;
    } else {
      logger.withContext({ op: 'products-bulk.insert', ...safeLogErrorContext(error) }).error('[PRODUCTS-BULK] Batch insert error');
      errors.push({ row: i + 1, reason: 'Batch insert failed. Check product data and try again.' });
    }
  }

  return NextResponse.json({
    success: true,
    imported: inserted,
    skipped: products.length - inserted,
    errors: errors.length > 0 ? errors : undefined,
  });
}
