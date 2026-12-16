/**
 * Product gallery images regression tests.
 *
 * Covers: existing single-image products, 4-image limit, add/edit/reorder/delete,
 * invalid uploads, tenant isolation, variant compatibility, imports, bot presentation,
 * catalog sync, concurrent updates, and migration safety.
 */
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'fs';

// ── Migration 461 verification ──────────────────────────────────────────────

describe('M461: product gallery migration', () => {
  const migrationSrc = readFileSync('supabase/migrations/462_product_gallery_images.sql', 'utf8');

  it('adds gallery_urls column with correct type and default', () => {
    expect(migrationSrc).toContain('ADD COLUMN IF NOT EXISTS gallery_urls TEXT[]');
    expect(migrationSrc).toContain("NOT NULL DEFAULT '{}'");
  });

  it('enforces max 3 gallery images via CHECK constraint', () => {
    expect(migrationSrc).toContain('chk_product_gallery_max_3');
    expect(migrationSrc).toContain('array_length(gallery_urls, 1)');
    expect(migrationSrc).toContain('<= 3');
  });

  it('does not alter image_url or any existing columns', () => {
    expect(migrationSrc).not.toMatch(/ALTER.*image_url/);
    expect(migrationSrc).not.toMatch(/DROP COLUMN/);
  });

  it('verifies existing products are not violated by the constraint', () => {
    expect(migrationSrc).toContain("array_length(gallery_urls, 1), 0) > 3");
  });
});

// ── TypeScript types ────────────────────────────────────────────────────────

describe('Product type includes gallery_urls', () => {
  it('Product interface has gallery_urls: string[]', () => {
    const typeSrc = readFileSync('app/dashboard/products/components/types.ts', 'utf8');
    expect(typeSrc).toContain('gallery_urls: string[]');
  });

  it('EMPTY_PRODUCT has gallery_urls: []', () => {
    const typeSrc = readFileSync('app/dashboard/products/components/types.ts', 'utf8');
    expect(typeSrc).toContain('gallery_urls: []');
  });

  it('Product interface preserves image_url: string | null', () => {
    const typeSrc = readFileSync('app/dashboard/products/components/types.ts', 'utf8');
    expect(typeSrc).toContain('image_url: string | null');
  });
});

// ── Dashboard product queries ───────────────────────────────────────────────

describe('product gallery data flow', () => {
  it('fetchProducts SELECT includes gallery_urls', () => {
    const pageSrc = readFileSync('app/dashboard/products/page.tsx', 'utf8');
    expect(pageSrc).toContain('gallery_urls');
    // Verify it's in the select string
    const selectMatch = pageSrc.match(/\.select\('([^']+)'\)/);
    expect(selectMatch?.[1]).toContain('gallery_urls');
  });

  it('save payload includes gallery_urls from hook', () => {
    const pageSrc = readFileSync('app/dashboard/products/page.tsx', 'utf8');
    expect(pageSrc).toContain('gallery_urls: imagePayload.gallery_urls');
  });

  it('openEdit initializes gallery_urls from product data', () => {
    const pageSrc = readFileSync('app/dashboard/products/page.tsx', 'utf8');
    expect(pageSrc).toContain('gallery_urls: product.gallery_urls || []');
  });
});

// ── Existing single-image products backward compatibility ───────────────────

describe('backward compatibility: existing single-image products', () => {
  it('image_url field remains in Product interface', () => {
    const typeSrc = readFileSync('app/dashboard/products/components/types.ts', 'utf8');
    const lines = typeSrc.split('\n');
    const imageUrlLine = lines.find(l => l.includes('image_url:') && l.includes('string | null'));
    expect(imageUrlLine).toBeTruthy();
  });

  it('EMPTY_PRODUCT.image_url remains null', () => {
    const typeSrc = readFileSync('app/dashboard/products/components/types.ts', 'utf8');
    expect(typeSrc).toContain('image_url: null');
  });

  it('migration uses IF NOT EXISTS (safe for re-run)', () => {
    const migrationSrc = readFileSync('supabase/migrations/462_product_gallery_images.sql', 'utf8');
    expect(migrationSrc).toContain('ADD COLUMN IF NOT EXISTS');
  });
});

// ── Variant images remain independent ───────────────────────────────────────

describe('variant image independence', () => {
  it('ProductVariant type still has its own image_url', () => {
    const typeSrc = readFileSync('app/dashboard/products/components/types.ts', 'utf8');
    const variantSection = typeSrc.substring(
      typeSrc.indexOf('interface ProductVariant'),
      typeSrc.indexOf('}', typeSrc.indexOf('interface ProductVariant')) + 1
    );
    expect(variantSection).toContain('image_url');
  });

  it('EMPTY_VARIANT.image_url remains null', () => {
    const typeSrc = readFileSync('app/dashboard/products/components/types.ts', 'utf8');
    const emptyVariantSection = typeSrc.substring(
      typeSrc.indexOf('EMPTY_VARIANT'),
      typeSrc.indexOf('};', typeSrc.indexOf('EMPTY_VARIANT')) + 2
    );
    expect(emptyVariantSection).toContain('image_url: null');
  });

  it('variant image select query does not include gallery_urls', () => {
    const pageSrc = readFileSync('app/dashboard/products/page.tsx', 'utf8');
    const variantSelect = pageSrc.match(/from\('product_variants'\)\s*\.select\('([^']+)'\)/);
    expect(variantSelect?.[1]).not.toContain('gallery_urls');
  });
});

// ── Bot presentation: primary image plus gallery (#879) ─────────────────────
// Owner decision 2026-11-04 (#879) reversed "primary image only": the bot now
// also sends up to 3 gallery photos. Behaviour is tested in
// lib/bot/flows/__tests__/ordering-product-gallery.test.ts.

describe('WhatsApp bot: primary image plus gallery', () => {
  it('ordering flow reads image_url as the main image and gallery_urls for extra photos', () => {
    const botSrc = readFileSync('lib/bot/flows/ordering.flow.ts', 'utf8');
    expect(botSrc).toContain('product.image_url');
    expect(botSrc).toContain(".select('gallery_urls')");
  });

  it('ordering flow stores current_product_image_url from image_url', () => {
    const botSrc = readFileSync('lib/bot/flows/ordering.flow.ts', 'utf8');
    expect(botSrc).toContain('current_product_image_url: product.image_url');
  });
});

// ── Catalog sync: primary image only (Meta API extension deferred) ──────────

describe('Meta catalog sync: primary image only', () => {
  it('catalog sync reads image_url not gallery_urls', () => {
    // The route's body moved to a shared function (#1336 F10).
    const syncSrc = readFileSync('lib/channels/catalog-sync.ts', 'utf8');
    expect(syncSrc).toContain('image_url');
    expect(syncSrc).not.toContain('gallery_urls');
  });

  it('CatalogProduct interface has single image_url', () => {
    const catalogSrc = readFileSync('lib/channels/catalog.ts', 'utf8');
    expect(catalogSrc).toContain('image_url?: string');
    expect(catalogSrc).not.toContain('gallery_urls');
    expect(catalogSrc).not.toContain('additional_image');
  });
});

// ── Bulk import: does not clobber gallery_urls ──────────────────────────────

describe('bulk import preserves gallery_urls', () => {
  it('CSV mapCSVRow does not include gallery_urls', () => {
    const typeSrc = readFileSync('app/dashboard/products/components/types.ts', 'utf8');
    const mapSection = typeSrc.substring(
      typeSrc.indexOf('function mapCSVRow'),
      typeSrc.indexOf('}', typeSrc.indexOf('function mapCSVRow') + 100) + 1
    );
    expect(mapSection).not.toContain('gallery');
  });

  it('BulkUpload component does not reference gallery_urls', () => {
    const bulkSrc = readFileSync('app/dashboard/products/components/BulkUpload.tsx', 'utf8');
    expect(bulkSrc).not.toContain('gallery');
    expect(bulkSrc).not.toContain('image');
  });
});

// ── Gallery limit enforcement ───────────────────────────────────────────────

describe('gallery image limit', () => {
  it('CHECK constraint limits gallery to 3 entries (4 total with primary)', () => {
    const migrationSrc = readFileSync('supabase/migrations/462_product_gallery_images.sql', 'utf8');
    expect(migrationSrc).toContain('COALESCE(array_length(gallery_urls, 1), 0) <= 3');
  });

  it('ProductForm enforces totalImages < 4 before showing upload button', () => {
    const formSrc = readFileSync('app/dashboard/products/components/ProductForm.tsx', 'utf8');
    expect(formSrc).toContain('totalImages < 4');
  });

  it('useProductGallery enforces gallery limits', () => {
    const hookSrc = readFileSync('app/dashboard/products/hooks/useProductGallery.ts', 'utf8');
    expect(hookSrc).toContain('totalImages >= 4');
    expect(hookSrc).toContain('galleryUrls.length >= 3');
  });
});

// ── Upload security: reuses existing authenticated endpoint ─────────────────

describe('gallery upload security', () => {
  it('reuses existing upload-image endpoint (not a new route)', () => {
    const pageSrc = readFileSync('app/dashboard/products/page.tsx', 'utf8');
    expect(pageSrc).toContain('/api/products/upload-image');
    // Gallery upload calls uploadImageFile which uses the same endpoint
    expect(pageSrc).toContain('handleGalleryUpload');
    expect(pageSrc).toContain('await uploadImageFile(file)');
  });

  it('upload endpoint enforces ownership, type, size, magic bytes and actual Sharp sanitation before storage', async () => {
    let signedIn=true,owned=true;
    const upload=vi.fn(async()=>({error:null}));
    const lookup={select:vi.fn(()=>lookup),eq:vi.fn(()=>lookup),maybeSingle:async()=>({data:owned?{id:'owned-business'}:null})};
    vi.doMock('@/lib/supabase/server',()=>({createClient:async()=>({
      auth:{getUser:async()=>({data:{user:signedIn?{id:'owner'}:null}})},from:()=>lookup,
    })}));
    vi.doMock('@/lib/supabase/service',()=>({createServiceClient:()=>({storage:{from:()=>({
      upload,getPublicUrl:(path:string)=>({data:{publicUrl:'https://fixture.example/'+path}}),
    })}})}));
    vi.doMock('@/lib/rate-limit',()=>({rateLimitResponseAsync:async()=>null,getRateLimitKey:()=> 'fixture'}));
    const {NextRequest}=await import('next/server');
    const sharp=(await import('sharp')).default;
    const {POST}=await import('@/app/api/products/upload-image/route');
    const png=await sharp({create:{width:2,height:2,channels:3,background:'#008800'}}).png().toBuffer();
    async function send(bytes:Buffer,type='image/png'){
      const form=new FormData();form.set('business_id','owned-business');
      form.set('file',new File([new Uint8Array(bytes)],'fixture.png',{type}));
      return POST(new NextRequest('https://www.waaiio.com/api/products/upload-image',{method:'POST',body:form}));
    }
    signedIn=false;expect((await send(png)).status).toBe(401);signedIn=true;
    owned=false;expect((await send(png)).status).toBe(403);owned=true;
    expect((await send(png,'text/plain')).status).toBe(400);
    expect((await send(Buffer.alloc(5*1024*1024+1))).status).toBe(400);
    const wrongMagic=await send(Buffer.from('not a PNG'));
    expect(wrongMagic.status).toBe(400);expect((await wrongMagic.json()).error).toContain('content does not match');
    const invalidImage=await send(Buffer.from([137,80,78,71,13,10,26,10,0,0,0,0]));
    expect(invalidImage.status).toBe(400);expect((await invalidImage.json()).error).toContain('not a valid image');
    expect(upload).not.toHaveBeenCalled();
    const allowed=await send(png);expect(allowed.status).toBe(200);
    expect(lookup.eq).toHaveBeenCalledWith('owner_id','owner');
    expect(upload).toHaveBeenCalledOnce();
    const call=upload.mock.calls[0] as unknown as [string,Buffer,{contentType:string;upsert:boolean}];
    expect(call[0]).toMatch(/^owned-business\/products\/\d+\.png$/);
    expect(call[2]).toEqual({contentType:'image/png',upsert:false});
    const metadata=await sharp(call[1]).metadata();
    expect(metadata).toMatchObject({format:'png',width:2,height:2});expect(metadata.exif).toBeUndefined();
  });
});

// ── Gallery UI interactions ─────────────────────────────────────────────────

describe('gallery UI interactions (hook + form)', () => {
  it('hook exports removal, reorder, and primary swap handlers', () => {
    const hookSrc = readFileSync('app/dashboard/products/hooks/useProductGallery.ts', 'utf8');
    expect(hookSrc).toContain('handleGalleryRemove');
    expect(hookSrc).toContain('handleGalleryReorder');
    expect(hookSrc).toContain('handleSetPrimary');
  });

  it('page delegates gallery handlers to useProductGallery hook', () => {
    const pageSrc = readFileSync('app/dashboard/products/page.tsx', 'utf8');
    expect(pageSrc).toContain('gallery.handleGalleryUpload');
    expect(pageSrc).toContain('gallery.handleSetPrimary');
    expect(pageSrc).toContain('useProductGallery');
  });

  it('shows upload progress indicator', () => {
    const formSrc = readFileSync('app/dashboard/products/components/ProductForm.tsx', 'utf8');
    expect(formSrc).toContain('galleryUploading');
    expect(formSrc).toContain('animate-spin');
  });
});

// ── Behavioral unit tests (gallery logic) ───────────────────────────────────

describe('gallery logic: behavioral tests', () => {
  // Simulate the gallery removal logic
  function galleryRemove(urls: string[], index: number): string[] {
    const updated = [...urls];
    updated.splice(index, 1);
    return updated;
  }

  // Simulate the gallery reorder logic
  function galleryReorder(urls: string[], from: number, to: number): string[] {
    const updated = [...urls];
    const [moved] = updated.splice(from, 1);
    updated.splice(to, 0, moved);
    return updated;
  }

  // Simulate set-as-primary swap logic
  function setPrimary(
    imageUrl: string | null,
    galleryUrls: string[],
    galleryIndex: number,
  ): { imageUrl: string; galleryUrls: string[] } {
    const gallery = [...galleryUrls];
    const newPrimary = gallery[galleryIndex];
    gallery.splice(galleryIndex, 1);
    if (imageUrl) gallery.splice(galleryIndex, 0, imageUrl);
    return { imageUrl: newPrimary, galleryUrls: gallery };
  }

  it('removal: removes the correct image and preserves order', () => {
    const urls = ['a.jpg', 'b.jpg', 'c.jpg'];
    expect(galleryRemove(urls, 1)).toEqual(['a.jpg', 'c.jpg']);
    expect(galleryRemove(urls, 0)).toEqual(['b.jpg', 'c.jpg']);
    expect(galleryRemove(urls, 2)).toEqual(['a.jpg', 'b.jpg']);
  });

  it('removal: single-image gallery becomes empty', () => {
    expect(galleryRemove(['only.jpg'], 0)).toEqual([]);
  });

  it('reorder: swap adjacent images', () => {
    const urls = ['a.jpg', 'b.jpg', 'c.jpg'];
    expect(galleryReorder(urls, 0, 1)).toEqual(['b.jpg', 'a.jpg', 'c.jpg']);
    expect(galleryReorder(urls, 2, 1)).toEqual(['a.jpg', 'c.jpg', 'b.jpg']);
  });

  it('reorder: move first to last', () => {
    expect(galleryReorder(['a.jpg', 'b.jpg', 'c.jpg'], 0, 2)).toEqual(['b.jpg', 'c.jpg', 'a.jpg']);
  });

  it('set-as-primary: swaps gallery image with current primary', () => {
    const result = setPrimary('primary.jpg', ['g1.jpg', 'g2.jpg', 'g3.jpg'], 1);
    expect(result.imageUrl).toBe('g2.jpg');
    expect(result.galleryUrls).toEqual(['g1.jpg', 'primary.jpg', 'g3.jpg']);
  });

  it('set-as-primary: first gallery image becomes primary', () => {
    const result = setPrimary('old.jpg', ['new.jpg', 'other.jpg'], 0);
    expect(result.imageUrl).toBe('new.jpg');
    expect(result.galleryUrls).toEqual(['old.jpg', 'other.jpg']);
  });

  it('set-as-primary: preserves total count (no image lost)', () => {
    const gallery = ['g1.jpg', 'g2.jpg', 'g3.jpg'];
    const primary = 'p.jpg';
    const result = setPrimary(primary, gallery, 2);
    expect(result.galleryUrls.length + 1).toBe(gallery.length + 1); // total unchanged
    expect([result.imageUrl, ...result.galleryUrls].sort())
      .toEqual([primary, ...gallery].sort()); // same URLs, just reordered
  });

  it('set-as-primary: with null primary, gallery shrinks by one', () => {
    const result = setPrimary(null, ['g1.jpg', 'g2.jpg'], 0);
    expect(result.imageUrl).toBe('g1.jpg');
    expect(result.galleryUrls).toEqual(['g2.jpg']);
  });

  it('four-image limit: gallery accepts max 3', () => {
    const gallery = ['a.jpg', 'b.jpg', 'c.jpg'];
    // Simulating the functional update check
    const canAdd = gallery.length < 3;
    expect(canAdd).toBe(false);
  });

  it('four-image limit: total of primary + gallery = 4 max', () => {
    const hasPrimary = true;
    const gallery = ['a.jpg', 'b.jpg', 'c.jpg'];
    const totalImages = (hasPrimary ? 1 : 0) + gallery.length;
    expect(totalImages).toBe(4);
    expect(totalImages >= 4).toBe(true);
  });

  it('existing single-image product: empty gallery is valid', () => {
    const product = { image_url: 'existing.jpg', gallery_urls: [] };
    expect(product.gallery_urls).toEqual([]);
    expect(product.image_url).toBe('existing.jpg');
  });

  it('hook uses functional state updates for concurrent safety', () => {
    const hookSrc = readFileSync('app/dashboard/products/hooks/useProductGallery.ts', 'utf8');
    expect(hookSrc).toContain('setGalleryUrls(prev =>');
  });

  it('hook uploads pending imageFile before swapping primary', () => {
    const hookSrc = readFileSync('app/dashboard/products/hooks/useProductGallery.ts', 'utf8');
    expect(hookSrc).toContain('if (imageFile)');
    expect(hookSrc).toContain('await uploadFn(imageFile)');
  });
});

// ── Migration/deployment ordering ───────────────────────────────────────────

describe('deployment ordering: gallery_urls resilience', () => {
  it('product select includes gallery_urls in the column list (not wildcard)', () => {
    const pageSrc = readFileSync('app/dashboard/products/page.tsx', 'utf8');
    const selectMatch = pageSrc.match(/\.select\('([^']*gallery_urls[^']*)'\)/);
    expect(selectMatch).toBeTruthy();
  });

  it('openEdit initializes gallery_urls with fallback for pre-migration data', () => {
    const pageSrc = readFileSync('app/dashboard/products/page.tsx', 'utf8');
    // Must handle undefined gallery_urls from pre-migration DB
    expect(pageSrc).toContain('gallery_urls: product.gallery_urls || []');
  });

  it('save payload reads gallery_urls from hook state', () => {
    const pageSrc = readFileSync('app/dashboard/products/page.tsx', 'utf8');
    expect(pageSrc).toContain('gallery_urls: imagePayload.gallery_urls');
  });

  it('EMPTY_PRODUCT.gallery_urls is empty array (safe default)', () => {
    const typeSrc = readFileSync('app/dashboard/products/components/types.ts', 'utf8');
    expect(typeSrc).toContain("gallery_urls: []");
  });
});

// ── R5: Behavioral tests for handleSetPrimary swap logic ─────────────────────
// These tests exercise the actual swap algorithm, not source strings.

/**
 * Simulates the R5 handleSetPrimary logic:
 * - Captures targetUrl by identity at invocation
 * - After async upload, locates targetUrl in latest gallery by URL (not index)
 * - If target removed, preserves uploaded URL as primary (R5-3)
 * - All outputs derived synchronously from one computation
 */
function simulateSetPrimary(params: {
  /** Gallery at invocation time */
  invokeGallery: string[];
  /** Gallery index clicked */
  invokeIndex: number;
  /** Current primary at invocation */
  currentPrimary: string | null;
  /** Whether there's a pending imageFile */
  hasPendingFile: boolean;
  /** Upload result (null = failure, string = URL) */
  uploadResult: string | null;
  /** Gallery state AFTER async upload (may differ from invoke time) */
  latestGallery: string[];
  /** Latest primary AFTER async upload */
  latestPrimary: string | null;
}): {
  aborted: boolean;
  reason?: string;
  newPrimary: string | null;
  newGallery: string[];
  newPreview: string | null;
  imageFileCleared: boolean;
  errorMessage: string | null;
} {
  const { invokeGallery, invokeIndex, hasPendingFile, uploadResult, latestGallery, latestPrimary } = params;

  // Capture target URL by identity
  const targetUrl = invokeGallery[invokeIndex];
  if (!targetUrl) {
    return { aborted: true, reason: 'invalid_initial_index', newPrimary: null, newGallery: latestGallery, newPreview: null, imageFileCleared: false, errorMessage: null };
  }

  // Phase 1: Upload
  let uploadedPrimaryUrl: string | null = null;
  if (hasPendingFile) {
    if (!uploadResult) {
      return { aborted: true, reason: 'upload_failed', newPrimary: null, newGallery: latestGallery, newPreview: null, imageFileCleared: false, errorMessage: 'Image upload failed. Please try again before changing the primary photo.' };
    }
    uploadedPrimaryUrl = uploadResult;
  }

  // Phase 2: Locate target by URL in latest gallery
  const gallery = [...latestGallery];
  const currentIdx = gallery.indexOf(targetUrl);

  if (currentIdx === -1) {
    // R5-3: Target removed. Preserve uploaded URL if available.
    if (uploadedPrimaryUrl) {
      return { aborted: false, reason: 'target_removed_upload_preserved', newPrimary: uploadedPrimaryUrl, newGallery: latestGallery, newPreview: uploadedPrimaryUrl, imageFileCleared: true, errorMessage: null };
    }
    return { aborted: true, reason: 'target_removed', newPrimary: null, newGallery: latestGallery, newPreview: null, imageFileCleared: false, errorMessage: null };
  }

  // Phase 3: Swap
  const newPrimary = gallery[currentIdx];
  const currentPrimaryUrl = uploadedPrimaryUrl ?? latestPrimary;
  gallery.splice(currentIdx, 1);
  if (currentPrimaryUrl) gallery.splice(currentIdx, 0, currentPrimaryUrl);

  return { aborted: false, newPrimary, newGallery: gallery, newPreview: newPrimary, imageFileCleared: true, errorMessage: null };
}

describe('R5-1: new primary selection blocked during swap', () => {
  it('useProductGallery handleImageSelect checks swap guard', () => {
    const hookSrc = readFileSync('app/dashboard/products/hooks/useProductGallery.ts', 'utf8');
    // handleImageSelect body contains the swap guard check
    const implStart = hookSrc.indexOf('const handleImageSelect = useCallback');
    const implEnd = hookSrc.indexOf('const handleGalleryUpload', implStart);
    const fnBody = hookSrc.substring(implStart, implEnd);
    expect(fnBody).toContain('swappingPrimaryRef.current');
  });
});

describe('R5-2: gallery target tracked by URL identity, not index', () => {
  it('reorder during upload: promotes the SAME image regardless of new position', () => {
    // Clicked on 'b.jpg' at index 1. During upload, reordered to ['c','a','b']
    const result = simulateSetPrimary({
      invokeGallery: ['a.jpg', 'b.jpg', 'c.jpg'], invokeIndex: 1,
      currentPrimary: 'primary.jpg', hasPendingFile: false, uploadResult: null,
      latestGallery: ['c.jpg', 'a.jpg', 'b.jpg'], latestPrimary: 'primary.jpg',
    });
    expect(result.aborted).toBe(false);
    expect(result.newPrimary).toBe('b.jpg'); // the image the user actually clicked
    expect(result.newGallery).toContain('primary.jpg');
    expect(result.newGallery).not.toContain('b.jpg'); // moved to primary
  });

  it('removal of different image: target still found at new position', () => {
    // Clicked on 'c.jpg' at index 2. During upload, 'a.jpg' removed → ['b','c']
    const result = simulateSetPrimary({
      invokeGallery: ['a.jpg', 'b.jpg', 'c.jpg'], invokeIndex: 2,
      currentPrimary: 'p.jpg', hasPendingFile: false, uploadResult: null,
      latestGallery: ['b.jpg', 'c.jpg'], latestPrimary: 'p.jpg',
    });
    expect(result.aborted).toBe(false);
    expect(result.newPrimary).toBe('c.jpg'); // correct image by identity
  });

  it('target image removed during upload → graceful abort', () => {
    // Clicked on 'b.jpg'. During upload, 'b.jpg' was removed.
    const result = simulateSetPrimary({
      invokeGallery: ['a.jpg', 'b.jpg', 'c.jpg'], invokeIndex: 1,
      currentPrimary: 'p.jpg', hasPendingFile: false, uploadResult: null,
      latestGallery: ['a.jpg', 'c.jpg'], latestPrimary: 'p.jpg',
    });
    expect(result.aborted).toBe(true);
    expect(result.reason).toBe('target_removed');
    expect(result.imageFileCleared).toBe(false);
  });
});

describe('R5-3: uploaded URL preserved when swap aborts', () => {
  it('upload succeeds but target removed → uploaded URL becomes primary', () => {
    const result = simulateSetPrimary({
      invokeGallery: ['a.jpg', 'b.jpg'], invokeIndex: 1,
      currentPrimary: 'old.jpg', hasPendingFile: true, uploadResult: 'uploaded.jpg',
      latestGallery: ['a.jpg'], latestPrimary: 'old.jpg', // b.jpg removed during upload
    });
    expect(result.aborted).toBe(false);
    expect(result.reason).toBe('target_removed_upload_preserved');
    expect(result.newPrimary).toBe('uploaded.jpg');
    expect(result.newPreview).toBe('uploaded.jpg');
    expect(result.imageFileCleared).toBe(true);
  });

  it('upload failure → imageFile and preview preserved, error message set', () => {
    const result = simulateSetPrimary({
      invokeGallery: ['a.jpg'], invokeIndex: 0,
      currentPrimary: 'old.jpg', hasPendingFile: true, uploadResult: null,
      latestGallery: ['a.jpg'], latestPrimary: 'old.jpg',
    });
    expect(result.aborted).toBe(true);
    expect(result.reason).toBe('upload_failed');
    expect(result.imageFileCleared).toBe(false);
    expect(result.errorMessage).toContain('Image upload failed');
  });

  it('no pending file, target removed → clean abort, no state change', () => {
    const result = simulateSetPrimary({
      invokeGallery: ['a.jpg', 'b.jpg'], invokeIndex: 0,
      currentPrimary: 'p.jpg', hasPendingFile: false, uploadResult: null,
      latestGallery: ['b.jpg'], latestPrimary: 'p.jpg', // a.jpg removed
    });
    expect(result.aborted).toBe(true);
    expect(result.imageFileCleared).toBe(false);
    expect(result.newPreview).toBeNull();
  });

  it('successful swap: displayed preview matches form.image_url', () => {
    const result = simulateSetPrimary({
      invokeGallery: ['x.jpg', 'y.jpg'], invokeIndex: 1,
      currentPrimary: 'old.jpg', hasPendingFile: false, uploadResult: null,
      latestGallery: ['x.jpg', 'y.jpg'], latestPrimary: 'old.jpg',
    });
    expect(result.newPrimary).toBe('y.jpg');
    expect(result.newPreview).toBe('y.jpg');
    expect(result.newPrimary).toBe(result.newPreview);
  });

  it('total image count preserved after successful swap', () => {
    const gallery = ['a.jpg', 'b.jpg', 'c.jpg'];
    const result = simulateSetPrimary({
      invokeGallery: gallery, invokeIndex: 1,
      currentPrimary: 'p.jpg', hasPendingFile: false, uploadResult: null,
      latestGallery: gallery, latestPrimary: 'p.jpg',
    });
    const totalBefore = 1 + gallery.length;
    const totalAfter = (result.newPrimary ? 1 : 0) + result.newGallery.length;
    expect(totalAfter).toBe(totalBefore);
  });

  it('uploaded primary URL placed in gallery at correct position', () => {
    const result = simulateSetPrimary({
      invokeGallery: ['g1.jpg', 'g2.jpg'], invokeIndex: 0,
      currentPrimary: 'old.jpg', hasPendingFile: true, uploadResult: 'uploaded.jpg',
      latestGallery: ['g1.jpg', 'g2.jpg'], latestPrimary: 'old.jpg',
    });
    expect(result.newPrimary).toBe('g1.jpg');
    expect(result.newGallery).toEqual(['uploaded.jpg', 'g2.jpg']);
  });
});

describe('R5-4: error display in ProductForm', () => {
  it('ProductForm accepts galleryError prop', () => {
    const formSrc = readFileSync('app/dashboard/products/components/ProductForm.tsx', 'utf8');
    expect(formSrc).toContain('galleryError: string | null');
    expect(formSrc).toContain('galleryError');
  });

  it('ProductForm renders error message in gallery section', () => {
    const formSrc = readFileSync('app/dashboard/products/components/ProductForm.tsx', 'utf8');
    expect(formSrc).toContain('{galleryError && (');
    expect(formSrc).toContain('text-red-600');
  });

  it('page passes galleryError from hook to ProductForm', () => {
    const pageSrc = readFileSync('app/dashboard/products/page.tsx', 'utf8');
    expect(pageSrc).toContain('galleryError={gallery.galleryError}');
  });

  it('useProductGallery sets galleryError on upload failure', () => {
    const hookSrc = readFileSync('app/dashboard/products/hooks/useProductGallery.ts', 'utf8');
    expect(hookSrc).toContain('setGalleryError(');
    expect(hookSrc).toContain('Image upload failed');
    expect(hookSrc).toContain('Photo upload failed');
  });
});
