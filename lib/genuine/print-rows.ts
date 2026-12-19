import { createHmac, timingSafeEqual } from 'node:crypto';
import { buildVerifyUrl } from './links';
import { MAX_BATCH_ROWS, VERIFY_EXPORTS } from './service';
import type { ObjectIdentity, VerifyStorage } from './storage';

export const MAX_PRINT_ROWS = 250;
const CSV_HEADER = Buffer.from('code,qr_url\r\n');
const MAX_ROW_BYTES = 160; // canonical host, merchant code (30), item code (24), quotes and CRLF
const CURSOR_LIFETIME_MS = 15 * 60_000;

export class PrintExportError extends Error {
  constructor(readonly kind: 'invalid' | 'unavailable' | 'fit') { super('Verify print unavailable'); }
}

export interface PrintRow {
  code: string;
  url: string;
}
interface PrintScope {
  actor: string;
  businessId: string;
  lineId: string;
  batchId: string;
  exportId: string;
  expectedRows: number;
  expiresAt: number;
}
interface CursorPosition {
  offset: number;
  row: number;
  expiresAt: number;
}

// The key is purpose-derived from the existing server-only 256-bit encryption
// key, not used directly as a code hash. Cursor payload contains only positions
// and expiry; ownership, export identity, expected rows and ETag are bound
// inside the MAC and never returned as plaintext.
function cursorMac(payload: string, scope: PrintScope, identity: ObjectIdentity): Buffer {
  const encryption = process.env.TOKEN_ENCRYPTION_KEY;
  if (!encryption || !/^[a-f0-9]{64}$/i.test(encryption)) throw new PrintExportError('unavailable');
  const key = createHmac('sha256', Buffer.from(encryption, 'hex')).update('waaiio:verify:print-cursor:v1').digest();
  return createHmac('sha256', key).update(JSON.stringify([
    scope.actor, scope.businessId, scope.lineId, scope.batchId, scope.exportId,
    scope.expectedRows, scope.expiresAt, identity.bytes, identity.version, payload,
  ])).digest();
}

function encodeCursor(position: CursorPosition, scope: PrintScope, identity: ObjectIdentity): string {
  const payload = Buffer.from(JSON.stringify([position.offset, position.row, position.expiresAt])).toString('base64url');
  return payload + '.' + cursorMac(payload, scope, identity).toString('base64url');
}

function parseCursor(cursor: string | null, scope: PrintScope, identity: ObjectIdentity): CursorPosition {
  if (cursor === null) return { offset: CSV_HEADER.length, row: 0, expiresAt: Math.min(Date.now() + CURSOR_LIFETIME_MS, scope.expiresAt) };
  if (cursor.length > 300 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(cursor)) throw new PrintExportError('invalid');
  const [payload, signature] = cursor.split('.');
  const provided = Buffer.from(signature, 'base64url');
  const expected = cursorMac(payload, scope, identity);
  if (provided.length !== expected.length || provided.toString('base64url') !== signature ||
      !timingSafeEqual(provided, expected)) throw new PrintExportError('invalid');
  let value: unknown;
  try {
    const decoded = Buffer.from(payload, 'base64url');
    if (decoded.toString('base64url') !== payload) throw new PrintExportError('invalid');
    value = JSON.parse(decoded.toString('utf8'));
  } catch { throw new PrintExportError('invalid'); }
  if (!Array.isArray(value) || value.length !== 3 || !value.every(Number.isSafeInteger)) throw new PrintExportError('invalid');
  const [offset, row, expiresAt] = value;
  if (offset <= CSV_HEADER.length || offset >= identity.bytes || row < 1 || row >= scope.expectedRows ||
      expiresAt <= Date.now() || expiresAt > scope.expiresAt) throw new PrintExportError('invalid');
  return { offset, row, expiresAt };
}

/** Sequential read of up to 250 canonical rows from the existing immutable,
 * authorized CSV. No unbounded scans, arbitrary row offsets or raw cursor data. */
export async function readPrintRows(
  storage: Pick<VerifyStorage, 'range'>,
  path: string,
  identity: ObjectIdentity,
  scope: PrintScope,
  botCode: string,
  count: number,
  cursor: string | null,
): Promise<{ rows: PrintRow[]; through: number; nextCursor: string | null; cursorExpiresAt: number }> {
  if (!Number.isSafeInteger(count) || count < 1 || count > MAX_PRINT_ROWS ||
      !Number.isSafeInteger(scope.expectedRows) || scope.expectedRows < 1 || scope.expectedRows > MAX_BATCH_ROWS ||
      !Number.isFinite(scope.expiresAt) || scope.expiresAt <= Date.now() ||
      !Number.isSafeInteger(identity.bytes) || identity.bytes < CSV_HEADER.length + 1 ||
      identity.bytes > CSV_HEADER.length + scope.expectedRows * MAX_ROW_BYTES ||
      !identity.version || identity.version.startsWith('W/')) throw new PrintExportError('invalid');

  const position = parseCursor(cursor, scope, identity);
  const requested = Math.min(count, scope.expectedRows - position.row);
  const start = position.row === 0 ? 0 : position.offset - 2;
  const prefix = position.offset - start;
  const end = Math.min(identity.bytes, start + prefix + requested * MAX_ROW_BYTES) - 1;
  // The requested range cannot exceed 40,016 bytes, well below storage's
  // 1 MiB range maximum; its implementation verifies ETag and Content-Range.
  const bytes = await storage.range(VERIFY_EXPORTS, path, identity, start, end);
  if (bytes.length !== end - start + 1 ||
      (position.row === 0 ? !bytes.subarray(0, prefix).equals(CSV_HEADER)
        : !bytes.subarray(0, 2).equals(Buffer.from('\r\n')))) throw new PrintExportError('unavailable');

  const rows: PrintRow[] = [];
  let offset = prefix;
  for (let i = 0; i < requested; i++) {
    const newline = bytes.indexOf('\r\n', offset);
    if (newline < 0 || newline + 2 - offset > MAX_ROW_BYTES) throw new PrintExportError('unavailable');
    const record = bytes.subarray(offset, newline).toString('latin1');
    const match = /^"([A-Z0-9]{10,24})","([^"\r\n]+)"$/.exec(record);
    if (!match) throw new PrintExportError('unavailable');
    const [, code, url] = match;
    let canonical: string;
    try { canonical = buildVerifyUrl(botCode, code); } catch { throw new PrintExportError('unavailable'); }
    if (url !== canonical) throw new PrintExportError('unavailable');
    rows.push({ code, url });
    offset = newline + 2;
  }

  const through = position.row + rows.length;
  const nextOffset = start + offset;
  if ((through === scope.expectedRows) !== (nextOffset === identity.bytes) || nextOffset > identity.bytes) {
    throw new PrintExportError('unavailable');
  }
  if (position.expiresAt <= Date.now()) throw new PrintExportError('unavailable');
  const nextCursor = through === scope.expectedRows ? null : encodeCursor({
    offset: nextOffset, row: through, expiresAt: Math.min(Date.now() + CURSOR_LIFETIME_MS, scope.expiresAt),
  }, scope, identity);
  return { rows, through, nextCursor, cursorExpiresAt: position.expiresAt };
}
