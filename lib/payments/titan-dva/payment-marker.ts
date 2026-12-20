/** DVA-created payment rows are owned by verified-transfer authority. */
export function isTitanDvaPayment(metadata: unknown): boolean {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return false;
  const marker = (metadata as Record<string, unknown>).dva;
  return marker === true || marker === 'true';
}
