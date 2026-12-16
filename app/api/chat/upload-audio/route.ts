import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';
import { validateFileSignature } from '@/lib/security/validate-file';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { PRIVATE_UPLOADS_BUCKET, chatAudioType, isPrivateUploadPathFor, newObjectName } from '@/lib/storage/private-uploads';

export async function POST(request: NextRequest) {
  const limit = await rateLimitResponseAsync(getRateLimitKey(request, 'upload-audio'), 20, 60_000);
  if (limit) return limit;

  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const formData = await request.formData();
  const file = formData.get('file') as File | null;
  const businessId = formData.get('businessId') as string | null;

  if (!file || !businessId) {
    return NextResponse.json(
      { error: 'Missing required fields: file, businessId' },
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

  // Validate MIME type
  const allowed = ['audio/webm', 'audio/ogg', 'audio/mp4', 'audio/mpeg'];
  if (!allowed.includes(file.type)) {
    return NextResponse.json({ error: 'Only WebM, OGG, MP4, and MPEG audio files are allowed' }, { status: 400 });
  }

  // Validate file size (16MB max)
  if (file.size > 16 * 1024 * 1024) {
    return NextResponse.json({ error: 'Audio must be under 16MB' }, { status: 400 });
  }

  // One of the bucket's plain voice-note types (M634); the allow-list above is a subset.
  const audioType = chatAudioType(file.type);
  if (!audioType) {
    return NextResponse.json({ error: 'Only WebM, OGG, MP4, and MPEG audio files are allowed' }, { status: 400 });
  }
  const ext = audioType.ext;
  // Private bucket (M634). Path starts with business_id: the owner policy checks
  // (storage.foldername(name))[1] = a business the caller owns.
  const path = `${businessId}/chat-audio/${newObjectName(ext)}`;
  if (!isPrivateUploadPathFor(path, businessId, 'chat-audio')) {
    return NextResponse.json({ error: 'Business not found or unauthorized' }, { status: 403 });
  }

  // Validate magic bytes — reject files whose content doesn't match claimed type
  const buffer = Buffer.from(await file.arrayBuffer());
  const detected = validateFileSignature(buffer, file.type);
  if (!detected) {
    return NextResponse.json({ error: 'File content does not match its type. Upload rejected.' }, { status: 400 });
  }

  const { error: uploadError } = await supabase.storage
    .from(PRIVATE_UPLOADS_BUCKET)
    .upload(path, buffer, {
      contentType: audioType.contentType,
      upsert: false,
    });

  if (uploadError) {
    logger.withContext({ op: 'audio-upload.storage', ...safeLogErrorContext(uploadError) }).error('[AUDIO-UPLOAD] Storage error');
    return NextResponse.json({ error: 'Upload failed. Please try again.' }, { status: 500 });
  }

  // Only the object path is returned and stored; links are signed on read.
  return NextResponse.json({ success: true, path });
}
