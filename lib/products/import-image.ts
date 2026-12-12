import type { SupabaseClient } from '@supabase/supabase-js';
import { validateFileSignature } from '@/lib/security/validate-file';
import { sanitizeImage } from '@/lib/security/sanitize-image';
export const PRODUCT_IMAGE_TYPES=['image/jpeg','image/jpg','image/png','image/x-png','image/webp','image/gif','image/heic','image/heif'];
export class ProductImageError extends Error {}
export async function prepareProductImage(buffer:Buffer,contentType:string) {
  if(!PRODUCT_IMAGE_TYPES.includes(contentType)) throw new ProductImageError(`File type "${contentType}" not supported. Use JPEG, PNG, WebP, GIF, or HEIC.`);
  if(buffer.length>5*1024*1024) throw new ProductImageError('Image must be under 5MB');
  if(!validateFileSignature(buffer,contentType)) throw new ProductImageError('File content does not match its type. Upload rejected.');
  try {
    const clean=await sanitizeImage(buffer);
    return {...clean,ext:clean.format==='png'?'png':clean.format==='webp'?'webp':'jpg'};
  } catch { throw new ProductImageError('File is not a valid image. Upload rejected.'); }
}
export async function storeProductImage(service:SupabaseClient,path:string,buffer:Buffer,contentType:string) {
  const bucket=service.storage.from('business-documents');
  const {error}=await bucket.upload(path,buffer,{contentType,upsert:false});
  if(error) throw error;
  return bucket.getPublicUrl(path).data.publicUrl;
}
