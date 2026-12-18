export const MAX_BATCH_ROWS = 5_000_000;
export const MAX_IMPORT_BYTES = (MAX_BATCH_ROWS + 1) * 258;

export function validImportSize(bytes: unknown): bytes is number {
  return typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes >= 1 && bytes <= MAX_IMPORT_BYTES;
}
