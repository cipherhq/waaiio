/** The Owner-approved M644 correction was verified absent from both live ledgers.
 * Preserve the exact historical and corrected source hashes; only this M transition
 * is eligible for the additional lint and replay proof.
 */
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';

export const M644_CORRECTION_FILE = '644_web_bank_proof_authority.sql';
const M644_PATH = `supabase/migrations/${M644_CORRECTION_FILE}`;
const ORIGINAL_SHA256 = '132fd2388227b5a15f2845be5b8cf6998c3c4f573464bef139397dd3eeac1c46';
const CORRECTED_SHA256 = '8adac18a31f462af25b0da6ccd556a2908e34d961ef3d5a43bfdc1d15efbc1c6';
const EXACT_CHANGE = `M\0${M644_PATH}\0`;

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function isCorrectedM644Content(bytes: Buffer): boolean {
  return sha256(bytes) === CORRECTED_SHA256;
}

/** Remove only the verified M644 record from immutability classification.
 * The caller must lint/replay the corrected source separately and retain all
 * other records. Missing refs, non-exact records or mismatched blobs are blocked
 * by leaving the original raw diff intact.
 */
export function separateApprovedM644Correction(
  raw: string,
  baseSha: string,
  headSha: string,
  cwd?: string,
): { remainingRaw: string; corrected: boolean } {
  const unchanged = { remainingRaw: raw, corrected: false };
  if (!raw.endsWith('\0') || !/^[a-f0-9]{40}$/.test(baseSha) || !/^[a-f0-9]{40}$/.test(headSha)) return unchanged;

  const fields = raw.split('\0').slice(0, -1);
  const remaining: string[] = [];
  let found = false;
  for (let i = 0; i < fields.length;) {
    const status = fields[i];
    const count = status.startsWith('R') || status.startsWith('C') ? 3 : 2;
    const record = fields.slice(i, i + count);
    if (record.length !== count || record.some(field => !field)) return unchanged;
    if (status === 'M' && record[1] === M644_PATH) {
      if (found) return unchanged;
      found = true;
    } else {
      remaining.push(...record);
    }
    i += count;
  }
  if (!found) return unchanged;

  try {
    const options = { cwd, timeout: 30000, maxBuffer: 2 * 1024 * 1024 };
    const change = execFileSync('git', ['diff', '--name-status', '-z', baseSha, headSha, '--', M644_PATH], options);
    if (change.toString('utf-8') !== EXACT_CHANGE) return unchanged;
    for (const sha of [baseSha, headSha]) {
      const entry = execFileSync('git', ['ls-tree', sha, '--', M644_PATH], options).toString('utf-8');
      if (!entry.startsWith('100644 blob ')) return unchanged;
    }
    const original = execFileSync('git', ['show', `${baseSha}:${M644_PATH}`], options);
    const corrected = execFileSync('git', ['show', `${headSha}:${M644_PATH}`], options);
    if (sha256(original) !== ORIGINAL_SHA256 || !isCorrectedM644Content(corrected)) return unchanged;
  } catch {
    return unchanged;
  }
  return { remainingRaw: remaining.length ? `${remaining.join('\0')}\0` : '', corrected: true };
}
