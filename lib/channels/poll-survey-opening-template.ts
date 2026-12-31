import type { ResolvedChannel } from './channel-resolver';

/**
 * The template that opens the chat for a poll or survey send (Owner decision 2026-12-31).
 *
 * On Waaiio's own WhatsApp account (the shared number, and Waaiio-hosted numbers on that account), the
 * approved `feedback_request` has a "Leave Review" URL button that these sends cannot fill, so Meta refuses
 * it. That account's approved `business_update` takes the same [shop name, text] and has no button.
 * A shop's own account keeps its button-free `feedback_request` (lib/channels/provision-templates.ts).
 */
export function pollSurveyOpeningTemplate(
  channel: Pick<ResolvedChannel['channel'], 'channel_type' | 'waba_id'>,
): 'business_update' | 'feedback_request' {
  const platformWaba = process.env.META_CLOUD_WABA_ID?.trim();
  const onPlatformAccount = channel.channel_type === 'shared' || (!!platformWaba && channel.waba_id === platformWaba);
  return onPlatformAccount ? 'business_update' : 'feedback_request';
}
