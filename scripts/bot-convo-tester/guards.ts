/**
 * Conversation tester guards (#1665 r7 F3, F12, F13, S4). Every refusal throws, so a run fails
 * closed before its first message instead of skipping.
 *
 * Reused, not copied:
 * - `assertRobotStagingTarget` / `assertStagingSupabaseUrl` (scripts/robot/target-guard.ts):
 *   exactly https://staging.waaiio.com after the shared staging guard's checks, and the staging
 *   Supabase project only;
 * - `assertQaShop` (same file) over the shared list in scripts/qa-shops/shops.ts: the business id
 *   must be one of the four QA shops AND its name must start with "QA " and match that entry, so
 *   TestBiz, JHDC or any real merchant is refused;
 * - the reserved-range normaliser in lib/bot-capture/reserved-range.ts (0100–0189 for this tester).
 */
import { assertRobotStagingTarget, assertStagingSupabaseUrl, assertQaShop } from '../robot/target-guard';
import { QA_SHOPS, type QaShopKey } from '../qa-shops/shops';
import { assertSubRange, reservedPhone } from '../../lib/bot-capture/reserved-range';
import type { ChatGroup, ChatScript } from './types';

export { assertQaShop };

/** F3: the target is staging and the deployed build is the one the run was asked to test. */
export function assertTesterTarget(opts: { stagingUrl: string; supabaseUrl?: string; inputSha: string; deployedSha: string | null }): string {
  const origin = assertRobotStagingTarget(opts.stagingUrl);
  assertStagingSupabaseUrl(opts.supabaseUrl);
  if (!/^[0-9a-f]{40}$/.test(opts.inputSha)) throw new Error('FAIL-CLOSED: deployment_sha must be a full 40-hex SHA');
  if (opts.deployedSha !== opts.inputSha) throw new Error('FAIL-CLOSED: the deployed staging build is not the SHA this run was asked to test');
  return origin;
}

/** F12: the shop key resolves to one of the four QA shops, checked again by id and name. */
export function assertChatShop(key: QaShopKey): { id: string; name: string } {
  const shop = QA_SHOPS[key];
  if (!shop) throw new Error('FAIL-CLOSED: chat names a shop that is not a QA shop');
  assertQaShop({ id: shop.id, name: shop.name });
  return { id: shop.id, name: shop.name };
}

/**
 * F13: fixed customer numbers, reused every run. Groups share one number (G1 = c05→c19,
 * G2 = c06→c07, G3 = c10→c11); every other chat has its own. Suffixes are fixed so the mapping
 * never moves between runs: chats use 0100 + chat number, groups use 0150–0152, the canary 0160.
 * All of them are inside 0100–0189 (checked by `reservedPhone`).
 */
const GROUP_SUFFIX: Record<ChatGroup, number> = { G1: 150, G2: 151, G3: 152 };
export const GROUP_MEMBERS: Record<ChatGroup, readonly string[]> = { G1: ['c05', 'c19'], G2: ['c06', 'c07'], G3: ['c10', 'c11'] };
const CANARY_SUFFIX = 160;

export function phoneForChat(chat: Pick<ChatScript, 'id' | 'group'>): string {
  if (chat.group) {
    if (!GROUP_MEMBERS[chat.group].includes(chat.id)) throw new Error(`FAIL-CLOSED: ${chat.id} is not a member of ${chat.group}`);
    return reservedPhone(GROUP_SUFFIX[chat.group], 'convo-tester');
  }
  if (chat.id === 'c00') return reservedPhone(CANARY_SUFFIX, 'convo-tester');
  const m = /^c(\d{2})$/.exec(chat.id);
  if (!m || Number(m[1]) < 1 || Number(m[1]) > 20) throw new Error('FAIL-CLOSED: chat id must be c00–c20');
  const grouped = Object.values(GROUP_MEMBERS).some(ids => ids.includes(chat.id));
  if (grouped) throw new Error(`FAIL-CLOSED: ${chat.id} belongs to a number group but has no group set`);
  return reservedPhone(100 + Number(m[1]), 'convo-tester');
}

/** S4: refuses any customer number outside 0100–0189. */
export function assertTesterPhone(phone: string): string {
  return assertSubRange(phone, 'convo-tester');
}
