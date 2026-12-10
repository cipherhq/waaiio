/**
 * Publishing a native WhatsApp form on the shop's current WhatsApp account. Server only.
 *
 * One body for the merchant's publish route and for the own-number move (#1336 S10, S12, S13), so both claim
 * each form version once by the same unique key and never repeat an ambiguous Meta attempt by themselves.
 */
import { createServiceClient } from '@/lib/supabase/service';
import { ChannelResolver } from '@/lib/channels/channel-resolver';
import type { MetaCloudService } from '@/lib/channels/meta-cloud';
import { compilePublication, type NativeFormConfig } from '@/lib/whatsapp-forms/publication';

type Db = ReturnType<typeof createServiceClient>;
export type PublishableForm = NativeFormConfig & { id: string; title: string };
export type PublishOutcome =
  | { ok: true; publicationId: string; already?: true }
  | { ok: false; status: number; error: string; reason?: 'event' | 'exists' | 'provider' };

/** The form's event, when it registers for one: 'none', 'upcoming' (published, today or later), 'unpublished'
 * (today or later, not published now) or 'passed' (earlier, or gone). Throws when it cannot be read. */
export async function formEventState(db: Db, businessId: string, eventId: unknown): Promise<'none' | 'upcoming' | 'unpublished' | 'passed'> {
  if (!eventId) return 'none';
  const { data, error } = await db.from('events').select('status,date').eq('id', eventId).eq('business_id', businessId).maybeSingle();
  if (error) throw new Error('Event lookup unavailable.');
  if (!data || String(data.date) < new Date().toISOString().slice(0, 10)) return 'passed';
  return data.status === 'published' ? 'upcoming' : 'unpublished';
}

/** The merchant route's body (app/api/forms/native-flow/publish), after its owner, switch and rate-limit checks.
 * `autoRetry` (#1336 S12 case 3): the new row is the one automatic retry, marked in the same insert. */
export async function publishNativeForm(db: Db, businessId: string, form: PublishableForm, options: { autoRetry?: boolean } = {}): Promise<PublishOutcome> {
  let compiled;
  try { compiled = compilePublication(form); } catch (error) { return { ok: false, status: 422, error: error instanceof Error ? error.message : 'Invalid native form.' }; }
  const eventId = compiled.config.settings?.registration_event_id;
  if (eventId) {
    let event;
    try { event = await formEventState(db, businessId, eventId); } catch { return { ok: false, status: 503, error: 'Event lookup unavailable.' }; }
    if (event !== 'upcoming') return { ok: false, status: 422, error: 'Choose an upcoming published event belonging to this business.', reason: 'event' };
  }
  const resolved = await new ChannelResolver(db).resolveByBusinessId(businessId);
  const channel = resolved?.channel;
  if (!resolved?.cloud || !channel?.phone_number_id || !channel.waba_id) return { ok: false, status: 422, error: "WhatsApp isn't connected for this business yet. Please contact support." };
  // A unique database row claims this exact revision. An ambiguous provider attempt
  // cannot be automatically repeated by concurrent requests or a browser retry.
  const { data: publication, error } = await db.from('native_form_publications').insert({
    form_id: form.id, business_id: businessId, channel_id: channel.id,
    phone_number_id: channel.phone_number_id, waba_id: channel.waba_id,
    config: compiled.config, flow_json: compiled.flowJson, revision: compiled.revision,
    ...(options.autoRetry ? { auto_retried_at: new Date().toISOString() } : {}),
  }).select('id').single();
  if (error) {
    if (error.code !== '23505') return { ok: false, status: 503, error: 'Publication could not be reserved.' };
    const { data: existing, error: lookupError } = await db.from('native_form_publications').select('id,status')
      .eq('form_id', form.id).eq('business_id', businessId).eq('revision', compiled.revision)
      .eq('channel_id', channel.id).eq('phone_number_id', channel.phone_number_id).eq('waba_id', channel.waba_id).maybeSingle();
    if (lookupError) return { ok: false, status: 503, error: 'Publication lookup unavailable.' };
    if (existing?.status === 'published') return { ok: true, publicationId: existing.id, already: true };
    return { ok: false, status: 409, error: 'Publication is pending or needs provider review. No duplicate asset was created.', reason: 'exists' };
  }
  try {
    const assets = resolved.cloud.nativeFlowAssets(channel.waba_id);
    const asset = await assets.create(`Waaiio ${form.title} ${compiled.revision.slice(0, 12)}`);
    const { error: saveError } = await db.from('native_form_publications').update({ meta_flow_id: asset.flowId, status: 'draft' }).eq('id', publication.id).eq('status', 'creating');
    if (saveError) throw new Error('Asset binding could not be saved.');
    await uploadPublishVerify(db, businessId, assets, asset.flowId, compiled.flowJson,
      { id: channel.id, phone_number_id: channel.phone_number_id, waba_id: channel.waba_id });
    const { data: saved, error: finishError } = await db.rpc('complete_native_form_publication_591', { p_id: publication.id });
    if (finishError || saved !== true) throw new Error('Form changed during publication.');
    return { ok: true, publicationId: publication.id };
  } catch {
    await db.from('native_form_publications').update({ status: 'needs_review' }).eq('id', publication.id).neq('status', 'published');
    return { ok: false, status: 502, error: 'Publication was not completed. Provider state needs review before retrying.', reason: 'provider' };
  }
}

type Assets = ReturnType<MetaCloudService['nativeFlowAssets']>;
type Connection = { id: string; phone_number_id: string; waba_id: string };

async function uploadPublishVerify(db: Db, businessId: string, assets: Assets, flowId: string, flowJson: Record<string, unknown>, channel: Connection) {
  const upload = await assets.upload(flowId, flowJson);
  if (!upload.success) throw new Error('Meta rejected the form definition.');
  const published = await assets.publish(flowId);
  if (!published.success) throw new Error('Meta did not confirm publication.');
  const status = await assets.status(flowId);
  if (status.status !== 'PUBLISHED' || status.wabaId !== channel.waba_id) throw new Error('Publication account could not be verified.');
  await sameConnection(db, businessId, channel);
}

/** Resolve again after provider IO, so a channel switch never publishes into a different business connection.
 * Database authority checks config under lock. */
async function sameConnection(db: Db, businessId: string, channel: Connection) {
  const current = await new ChannelResolver(db).resolveByBusinessId(businessId);
  if (current?.channel.id !== channel.id || current.channel.phone_number_id !== channel.phone_number_id || current.channel.waba_id !== channel.waba_id) throw new Error('Connection changed.');
}

/**
 * #1336 S12 case 1 and S13: finish a row whose Meta form id is known. The caller has already claimed the row
 * (status 'draft', claimed_at now) with its own conditional statement. Never creates a Meta form: Meta's status
 * is read first; PUBLISHED is completed, DRAFT is uploaded and published, anything else (or another account)
 * leaves the row needs_review.
 */
export async function finishKnownNativeForm(db: Db, businessId: string, publicationId: string): Promise<PublishOutcome> {
  try {
    const { data: row, error } = await db.from('native_form_publications').select('id,channel_id,phone_number_id,waba_id,meta_flow_id,flow_json,config,status')
      .eq('id', publicationId).eq('business_id', businessId).maybeSingle();
    if (error || !row?.meta_flow_id || row.status !== 'draft') throw new Error('Publication is not ready to finish.');
    // As for a fresh publish: an event form is finished only while its event is upcoming and published.
    const eventId = (row.config as { settings?: { registration_event_id?: unknown } } | null)?.settings?.registration_event_id;
    if (eventId && await formEventState(db, businessId, eventId) !== 'upcoming') {
      await db.from('native_form_publications').update({ status: 'needs_review' }).eq('id', publicationId).neq('status', 'published');
      return { ok: false, status: 422, error: 'Choose an upcoming published event belonging to this business.', reason: 'event' };
    }
    const resolved = await new ChannelResolver(db).resolveByBusinessId(businessId);
    const channel: Connection = { id: row.channel_id, phone_number_id: row.phone_number_id, waba_id: row.waba_id };
    if (!resolved?.cloud || resolved.channel.id !== channel.id || resolved.channel.phone_number_id !== channel.phone_number_id
      || resolved.channel.waba_id !== channel.waba_id) throw new Error('Connection changed.');
    const assets = resolved.cloud.nativeFlowAssets(channel.waba_id);
    const current = await assets.status(row.meta_flow_id);
    if (current.wabaId !== channel.waba_id) throw new Error('Another account.');
    if (current.status === 'DRAFT') await uploadPublishVerify(db, businessId, assets, row.meta_flow_id, row.flow_json as Record<string, unknown>, channel);
    else if (current.status === 'PUBLISHED') await sameConnection(db, businessId, channel);
    else throw new Error('Meta form is not usable.');
    const { data: saved, error: finishError } = await db.rpc('complete_native_form_publication_591', { p_id: row.id });
    if (finishError || saved !== true) throw new Error('Form changed during publication.');
    return { ok: true, publicationId: row.id };
  } catch {
    await db.from('native_form_publications').update({ status: 'needs_review' }).eq('id', publicationId).neq('status', 'published');
    return { ok: false, status: 502, error: 'Publication was not completed. Provider state needs review before retrying.', reason: 'provider' };
  }
}
