/**
 * M618: stop conditions and the Owner report settings: the exact parameters their admin step-ups are bound to, and the
 * stop codes the desk shows. The admin app sends these objects to /api/admin/step-up/prepare (hashed there as
 * sha256(stableStringify(params))); the routes pass the same normalised values to the database, which builds the same
 * text and refuses a mismatch (step_up_invalid).
 *
 *  - 'delivery_stop_clear', target = the stop id: {owner_ok_ref, reason, stop_id} (private.wds_clear)
 *  - 'delivery_report_settings', target = 'report_settings': {email, send_minute, timezone} (private.wdo_settings_set)
 *
 * Dependency-free: imported by the Next.js routes and by the Vite admin app.
 */
import { trimSpaces } from './step-up-params';

/** Stop codes (requirements r3.1 §10a). SC2, SC7 and SC8 are the desk's switch; the rest open by themselves. */
export const STOP_CODES = ['SC1', 'SC2', 'SC4', 'SC5', 'SC6', 'SC7', 'SC8'] as const;
export type StopCode = typeof STOP_CODES[number];
export const DESK_STOP_CODES = ['SC2', 'SC7', 'SC8'] as const;
export type DeskStopCode = typeof DESK_STOP_CODES[number];

export function isDeskStopCode(code: unknown): code is DeskStopCode {
  return typeof code === 'string' && (DESK_STOP_CODES as readonly string[]).includes(code);
}

export const REPORT_SETTINGS_TARGET = 'report_settings';

export function stopClearStepUpParams(stopId: string, ownerOkRef: string, reason: string): Record<string, unknown> {
  return { owner_ok_ref: trimSpaces(ownerOkRef), reason: trimSpaces(reason), stop_id: stopId };
}

export interface ReportSettingsInput {
  email: string | null;
  sendMinute: number | null;
  timezone: string | null;
}

/** The values as the database stores them: empty → null; the address trimmed and in lower case. */
export function normaliseReportSettings(input: ReportSettingsInput): ReportSettingsInput {
  const email = trimSpaces(input.email ?? '').toLowerCase();
  const timezone = trimSpaces(input.timezone ?? '');
  return { email: email || null, sendMinute: input.sendMinute ?? null, timezone: timezone || null };
}

export function reportSettingsStepUpParams(input: ReportSettingsInput): Record<string, unknown> {
  const n = normaliseReportSettings(input);
  return { email: n.email, send_minute: n.sendMinute, timezone: n.timezone };
}

/** "HH:MM" ↔ minutes after midnight, for the report time field. */
export function minuteToClock(minute: number): string {
  return `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
}
export function clockToMinute(clock: string): number | null {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(clock.trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}
