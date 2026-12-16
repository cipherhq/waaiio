/** Shared core checks; merchant CSV coercion is deliberately retained. */
export function productCoreError(input: {name?:unknown;price?:unknown}, strictPrice=false): string | null {
  if(typeof input.name!=='string' || !input.name.trim()) return 'Missing product name';
  const price=strictPrice ? input.price : Number(input.price);
  if(typeof price!=='number' || Number.isNaN(price) || price<0
    || (strictPrice && (!Number.isSafeInteger(price) || price>2147483647))) return `Invalid price for "${input.name}"`;
  return null;
}
