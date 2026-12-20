// The sole environment-specific migration admitted by V3. The staging M662
// statement is immutable. Production has never received the held predecessor.
import { fail, sha256, canonicalJson } from './common.mjs';

export const M662 = '662_titan_dva_payable_exclusion';
export const M662_VARIANT_DIR = 'supabase/production-variants';
export const M662_VARIANT_SQL = `${M662_VARIANT_DIR}/${M662}.sql`;
export const M662_VARIANT_DELTA = `${M662_VARIANT_DIR}/${M662}.json`;
export const M662_PRODUCTION_ORACLE = 'waaiio_release_oracle_m662_production';
export const HELD_SIGNATURE = 'public.force_settle_executed_transfer(uuid,text,text,boolean,uuid)';
export const HELD_IDENTITY = 'function:public.force_settle_executed_transfer(p_payout_id uuid, p_transfer_ref text, p_reason text, p_attestation boolean, p_admin_id uuid)';
const CANONICAL_SHA256 = 'c9810feec296b2919217f35bb6c271827a9879a4747ab9c7abe3885bd84a52ca';

function replaceOnce(sql, original, replacement) {
  if (sql.split(original).length !== 2) fail('M662 production variant boundary changed');
  return sql.replace(original, replacement);
}

// Derive the only admitted variant from the exact reviewed canonical bytes:
// two predecessor/successor guard tuples and one replacement block are omitted.
// Explicitly enforce absence both before and after. All other bytes are retained.
export function deriveM662Production(canonical) {
  if (sha256(canonical) !== CANONICAL_SHA256) fail('Canonical M662 has changed');
  let sql = canonical.toString('utf8');
  for (const tag of ['m661_before', 'm661_after']) {
    const boundary = `DO $${tag}$\nDECLARE v record; found_fn record;\nBEGIN\n`;
    const section = sql.slice(sql.indexOf(boundary), sql.indexOf(`END; $${tag}$;`));
    const tuples = section.split('\n').filter(line => line.startsWith(`    ('${HELD_SIGNATURE}',`));
    if (tuples.length !== 1) fail('M662 production guard tuple changed');
    sql = replaceOnce(sql, tuples[0] + '\n', '');
    sql = replaceOnce(sql, boundary, boundary +
      `  IF to_regprocedure('${HELD_SIGNATURE}') IS NOT NULL THEN\n    RAISE EXCEPTION 'M662 production requires held function absent';\n  END IF;\n`);
  }
  const start = 'CREATE OR REPLACE FUNCTION public.force_settle_executed_transfer(';
  const end = '\n$function$;\n\n';
  if (sql.split(start).length !== 2) fail('M662 production replacement block changed');
  const from = sql.indexOf(start), through = sql.indexOf(end, from);
  if (through < 0 || sql.slice(through + end.length).startsWith('CREATE OR REPLACE FUNCTION public.tax_refund_payout_projection_980(') === false) fail('M662 production replacement block changed');
  return Buffer.from(sql.slice(0, from) + sql.slice(through + end.length), 'utf8');
}

export function verifyM662ProductionBytes(canonical, variant) {
  if (!deriveM662Production(canonical).equals(variant)) fail('M662 production statement differs from the reviewed derivation');
}

export function verifyM662ProductionDelta(canonical, variant) {
  const omitted = canonical.changes.filter(c => c.identity === HELD_IDENTITY);
  if (omitted.length !== 1 || omitted[0].operation !== 'modify' ||
    canonicalJson(canonical.changes.filter(c => c.identity !== HELD_IDENTITY)) !== canonicalJson(variant.changes)) {
    fail('M662 production catalog delta differs from the reviewed derivation');
  }
}
