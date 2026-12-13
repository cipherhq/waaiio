/**
 * Pre-agent business columns frozen at main 113d1977049e8e3b846f73297a67a509b84d828d.
 * Keep existing reads compatible before the agent column ACL migration. New
 * columns require an explicit access review rather than entering these payloads.
 */
// One flat comma-separated string because that is the column list PostgREST's select
// parser expects. It carries no TypeScript benefit: no Supabase client in this repo is
// constructed with a generated `Database` generic, so these rows are `any` either way.
// The order is the table's ordinal (attnum) order, which is what `*` returned, so
// response key order — and therefore the account-export CSV header order
// (app/api/account/export/csv-serializer.ts derives headers from Object.keys) — is
// unchanged. Keep new columns in ordinal order for that reason.
export const LEGACY_BUSINESS_FIELDS = 'id,owner_id,name,slug,description,cuisine_types,address,city,neighborhood,phone,email,status,whatsapp_plan,is_whitelabel,operating_hours,deposit_per_guest,cancellation_window_hours,max_advance_booking_days,rating_avg,rating_count,total_bookings,logo_url,cover_photo_url,menu_url,instagram_handle,bot_code,gupshup_app_id,created_at,updated_at,category,flow_type,subscription_tier,timezone,metadata,trial_ends_at,country_code,whatsapp_channel_id,wa_method,payment_gateway,payout_mode,verification_level,verification_status,verification_notes,verified_at,verified_by,payout_limit_monthly,recurring_enabled,state,zip_code,google_calendar_token,google_calendar_refresh_token,google_calendar_id,google_place_id,assigned_channel_id,whatsapp_catalog_id,custom_fee_percentage,custom_fee_flat,reseller_id,payment_channels,latitude,longitude,discovery_enabled,discovery_description,discovery_keywords,price_band,supports_delivery,delivery_radius_km,max_group_size,is_verified,growth_enabled,messaging_suspended,feature_trial_ends_at,phone_changed_at';
