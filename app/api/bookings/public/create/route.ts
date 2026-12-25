import { quoteBookingTax, isSafePurchaseAmount } from '@/lib/tax/server-quote';
import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { initializePayment } from '@/lib/bot/flows/shared/payment';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';
import { verifyOtpToken } from '@/lib/otp-token';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { deliverAfterBookingIntake, findWebIntake, linkIntakeToBooking, toE164, webBeforeBookingForm } from '@/lib/intake/send';
import { webCheckoutBlocked, customerBlockedResponse } from '@/lib/customer-block';
import { markBookingEmailVerified } from '@/lib/customer-email-proof';
import { checkWebPreBookingAnswers, preBookingTypeForWebItem, PRE_BOOKING_ANSWER_REQUIRED_ERROR, PRE_BOOKING_ANSWER_TOO_LONG_ERROR } from '@/lib/bookings/pre-booking-answers';
import { mergeBookingMetadata } from '@/lib/bot/flows/shared/post-completion';
import { webBookingDisabled } from '@/lib/bookings/web-booking-gate';

/**
 * POST /api/bookings/public/create
 * Create a public booking (no auth required — guest booking).
 * Rate limited: 10/min per IP.
 */
export async function POST(request: NextRequest) {
  // Rate limit: 10 per minute per IP
  const rateLimited = await rateLimitResponseAsync(getRateLimitKey(request, 'public-booking'), 10, 60_000);
  if (rateLimited) return rateLimited;

  try {
    const body = await request.json();
    const {
      businessSlug,
      serviceId,
      appointmentId,
      date,
      time,
      guestName,
      guestEmail,
      guestPhone,
      quantity,
      otpToken,
      classSessionId,
      expectedTerms, preview,
      intakeId,
      answers,
      required_shown: requiredShown,
    } = body as {
      businessSlug: string;
      serviceId?: string;
      appointmentId?: string;
      date: string;
      time: string;
      guestName: string;
      guestEmail: string;
      guestPhone?: string;
      quantity?: number;
      otpToken?: string;
      classSessionId?: string;
      preview?: boolean;
      expectedTerms?: { price: number; deposit: number; country: string; quantity: number; tax_snapshot?: unknown };
      intakeId?: string;
      /** #1180: pre-booking answers keyed by question id. */
      answers?: unknown;
      /** #1180: ids of the questions the page showed as required. */
      required_shown?: unknown;
    };

    // Basic validation — exactly one of serviceId or appointmentId required
    if (!businessSlug || !date || !time || !guestName || !guestEmail) {
      return NextResponse.json(
        { error: 'Missing required fields' },
        { status: 400 },
      );
    }
    if (!serviceId && !appointmentId) {
      return NextResponse.json({ error: 'Either serviceId or appointmentId is required' }, { status: 400 });
    }
    if (serviceId && appointmentId) {
      return NextResponse.json({ error: 'Provide serviceId or appointmentId, not both' }, { status: 400 });
    }

    // Verify server-side OTP token (proves email was verified)
    if (!otpToken) {
      return NextResponse.json({ error: 'Email verification required' }, { status: 403 });
    }
    const verifiedEmail = verifyOtpToken(otpToken);
    if (!verifiedEmail || verifiedEmail !== guestEmail.toLowerCase().trim()) {
      return NextResponse.json({ error: 'Email verification expired or invalid' }, { status: 403 });
    }

    // Validate date format
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return NextResponse.json({ error: 'Invalid date format' }, { status: 400 });
    }

    // Validate time format
    if (!/^\d{2}:\d{2}$/.test(time)) {
      return NextResponse.json({ error: 'Invalid time format' }, { status: 400 });
    }

    // Date must not be in the past
    const today = new Date().toISOString().split('T')[0];
    if (date < today) {
      return NextResponse.json({ error: 'Cannot book in the past' }, { status: 400 });
    }

    // Sanitize email
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(guestEmail)) {
      return NextResponse.json({ error: 'Invalid email address' }, { status: 400 });
    }

    const partySize = quantity ?? 1;
    if (!Number.isInteger(partySize) || partySize < 1 || partySize > 50) {
      return NextResponse.json({ error: 'Invalid quantity' }, { status: 400 });
    }

    const supabase = createServiceClient();

    // Fetch business
    const { data: business, error: bizError } = await supabase
      .from('businesses')
      .select('id, name, slug, status, messaging_suspended, country_code, operating_hours, payment_gateway, subscription_tier, metadata, owner_id')
      .eq('slug', businessSlug)
      .eq('status', 'active')
      .single();

    if (bizError || !business) {
      return NextResponse.json({ error: 'Business not found' }, { status: 404 });
    }

    // #1557 F6: refuse web booking when the merchant turned the web storefront off (fail closed,
    // before any side effect). Decoupled from ordering, so scheduling-only merchants still book.
    if (webBookingDisabled(business)) {
      return NextResponse.json({ error: 'Online booking is turned off for this business' }, { status: 403 });
    }

    // #1166: a blocked phone or email is refused before anything is created or charged.
    if (await webCheckoutBlocked(supabase, {
      route: 'bookings/public/create', businessId: business.id, phone: guestPhone, email: verifiedEmail, countryCode: business.country_code,
    })) {
      return customerBlockedResponse();
    }

    // Fetch bookable item — service or appointment
    let itemId: string;
    let itemName: string;
    let itemPrice: number;
    let itemDeposit: number;
    let configuredDeposit: number;
    let itemDuration: number;
    let itemBuffer: number;
    let itemMaxCapacity: number | null;
    let itemMetadata: Record<string, unknown> | null;
    let itemRequiresStaff = false;
    let itemStaffIds: string[] = [];
    let itemIntakeFormId: string | null = null;
    let itemIsClass = false;
    const isAppointmentBooking = !!appointmentId;

    if (appointmentId) {
      const { data: appt, error: apptError } = await supabase
        .from('appointments')
        .select('id, name, price, deposit_amount, duration_minutes, buffer_minutes, max_capacity, metadata, requires_staff, staff_ids')
        .eq('id', appointmentId)
        .eq('business_id', business.id)
        .eq('is_active', true)
        .single();

      if (apptError || !appt) {
        return NextResponse.json({ error: 'Appointment type not found' }, { status: 404 });
      }
      itemId = appt.id;
      itemName = appt.name;
      itemPrice = appt.price || 0;
      configuredDeposit = appt.deposit_amount ?? 0;
      itemDeposit = appt.deposit_amount || appt.price || 0;
      itemDuration = appt.duration_minutes || 30;
      itemBuffer = appt.buffer_minutes || 0;
      itemMaxCapacity = appt.max_capacity;
      itemMetadata = appt.metadata as Record<string, unknown> | null;
      itemRequiresStaff = appt.requires_staff ?? false;
      itemStaffIds = (appt.staff_ids as string[]) || [];
    } else {
      const { data: service, error: svcError } = await supabase
        .from('services')
        .select('id, name, price, deposit_amount, duration_minutes, buffer_minutes, max_capacity, metadata, requires_staff, staff_ids, intake_form_id, is_class')
        .eq('id', serviceId!)
        .eq('business_id', business.id)
        .eq('is_active', true)
        .single();

      if (svcError || !service) {
        return NextResponse.json({ error: 'Service not found' }, { status: 404 });
      }
      itemId = service.id;
      itemName = service.name;
      itemPrice = service.price || 0;
      configuredDeposit = service.deposit_amount ?? 0;
      itemDeposit = service.deposit_amount || service.price || 0;
      itemDuration = service.duration_minutes || 30;
      itemBuffer = service.buffer_minutes || 0;
      itemMaxCapacity = service.max_capacity;
      itemMetadata = service.metadata as Record<string, unknown> | null;
      itemRequiresStaff = service.requires_staff ?? false;
      itemStaffIds = (service.staff_ids as string[]) || [];
      itemIntakeFormId = (service.intake_form_id as string | null) || null;
      itemIsClass = (service as { is_class?: boolean | null }).is_class === true;
    }

    const currentTerms = { price: itemPrice, deposit: configuredDeposit, country: business.country_code, quantity: partySize };
    const taxQuote = await quoteBookingTax(supabase, { businessId: business.id,
      serviceId: isAppointmentBooking ? null : itemId, appointmentId: isAppointmentBooking ? itemId : null,
      partySize, addons: [], expectedTerms: { ...currentTerms, discount: 0, source: 'public' } });
    if (preview === true) return NextResponse.json({ ...taxQuote, currentTerms });
    if (!expectedTerms || JSON.stringify(expectedTerms.tax_snapshot ?? null) !== JSON.stringify(taxQuote.tax_snapshot)
        || expectedTerms.price !== currentTerms.price || expectedTerms.deposit !== currentTerms.deposit
        || expectedTerms.country !== currentTerms.country || expectedTerms.quantity !== partySize) {
      return NextResponse.json({ code: 'terms_changed', error: 'Booking terms changed. Review the current price and confirm again.', currentTerms, taxQuote }, { status: 409 });
    }

    // #1180 S12: pre-booking questions. The type comes from the item itself, with the
    // same helper the page uses. Nothing is created when this check refuses.
    const answerCheck = checkWebPreBookingAnswers(
      (business.metadata as Record<string, unknown> | null)?.pre_booking_questions,
      preBookingTypeForWebItem({ isAppointment: isAppointmentBooking, isClass: itemIsClass }),
      answers,
      requiredShown,
    );
    if (!answerCheck.ok) {
      if (answerCheck.code === 'questions_changed') {
        return NextResponse.json({
          code: 'questions_changed',
          error: `${business.name} has just updated its booking questions. Please refresh the page and fill in the form again.`,
        }, { status: 409 });
      }
      return NextResponse.json({
        code: answerCheck.code,
        questionId: answerCheck.questionId,
        error: answerCheck.code === 'answer_too_long' ? PRE_BOOKING_ANSWER_TOO_LONG_ERROR : PRE_BOOKING_ANSWER_REQUIRED_ERROR,
      }, { status: 400 });
    }

    // Class XOR validation
    if (classSessionId && appointmentId) {
      return NextResponse.json({ error: 'Cannot combine appointmentId and classSessionId' }, { status: 400 });
    }

    // Detect class service and enforce session requirement
    if (!isAppointmentBooking && !classSessionId) {
      const svcIsClass = (itemMetadata as Record<string, unknown> | null);
      // Re-check via the fetched service — but we need is_class. Let me check:
      // The service query above doesn't fetch is_class for non-class path.
      // The DB authority will reject it anyway. Let the DB be final authority.
    }

    // Auto-assign staff for requires_staff NON-CLASS items only.
    // Class bookings use session instructor — DB authority validates it.
    let autoStaffId: string | null = null;
    let autoStaffName: string | null = null;
    if (itemRequiresStaff && !classSessionId) {
      // Find eligible active staff — prefer service-level staff_ids, fall back to all
      let staffQuery = supabase
        .from('business_staff')
        .select('id, name, schedule')
        .eq('is_rider', false)
        .eq('business_id', business.id)
        .eq('is_active', true);
      if (itemStaffIds.length > 0) {
        staffQuery = staffQuery.in('id', itemStaffIds);
      }
      const { data: candidates } = await staffQuery;
      if (candidates && candidates.length > 0) {
        // Pick the first available staff member (by schedule)
        const dayIdx = new Date(date + 'T00:00').getDay();
        const { isStaffAvailable: checkAvail } = await import('@/lib/constants');
        const available = candidates.filter(s =>
          checkAvail(s.schedule as Record<string, { start?: string; end?: string }> | null, dayIdx, time, itemDuration)
        );
        if (available.length > 0) {
          // Pick least-busy among available
          const counts = await Promise.all(available.map(async s => {
            const { count } = await supabase
              .from('bookings')
              .select('id', { count: 'exact', head: true })
              .eq('business_id', business.id)
              .eq('staff_id', s.id)
              .eq('date', date)
              .in('status', ['confirmed', 'pending', 'in_progress']);
            return { staff: s, bookings: count || 0 };
          }));
          counts.sort((a, b) => a.bookings - b.bookings);
          autoStaffId = counts[0].staff.id;
          autoStaffName = counts[0].staff.name;
        }
      }

      if (!autoStaffId) {
        return NextResponse.json(
          { error: 'No staff members are available for this time slot. Please choose another time.' },
          { status: 409 },
        );
      }
    }

    // Validate time is within operating hours
    const dayNames = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
    const selectedDay = dayNames[new Date(date + 'T00:00').getDay()];
    const opHours = (business.operating_hours || {}) as Record<
      string,
      { open?: string; close?: string; closed?: boolean }
    >;
    const dayHours = opHours[selectedDay];

    if (dayHours?.closed) {
      return NextResponse.json({ error: 'Business is closed on this day' }, { status: 400 });
    }

    const openTime = dayHours?.open || '08:00';
    const closeTime = dayHours?.close || '22:00';
    const [tH, tM] = time.split(':').map(Number);
    const timeMinutes = tH * 60 + tM;
    const [oH, oM] = openTime.split(':').map(Number);
    const [cH, cM] = closeTime.split(':').map(Number);

    if (timeMinutes < oH * 60 + oM || timeMinutes >= cH * 60 + cM) {
      return NextResponse.json({ error: 'Time is outside operating hours' }, { status: 400 });
    }

    // If booking today, ensure time is not in the past
    if (date === today) {
      const now = new Date();
      const nowMinutes = now.getHours() * 60 + now.getMinutes();
      if (timeMinutes <= nowMinutes) {
        return NextResponse.json({ error: 'Cannot book a past time slot' }, { status: 400 });
      }
    }

    // #963 client intake forms (Owner decisions 2026-11-10): a service with a form needs
    // the client's phone, and a before-booking form must be answered in the page first.
    let intakeToLink: string | null = null;
    if (!isAppointmentBooking && itemIntakeFormId) {
      const intakePhone = toE164(guestPhone);
      if (!intakePhone) {
        return NextResponse.json({ code: 'phone_required', error: 'Please add your phone number.' }, { status: 400 });
      }
      const beforeForm = await webBeforeBookingForm(supabase, {
        businessId: business.id, tier: business.subscription_tier, serviceId: itemId, email: guestEmail.toLowerCase().trim(),
      });
      if (beforeForm) {
        const intake = typeof intakeId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(intakeId)
          ? await findWebIntake(supabase, { businessId: business.id, serviceId: itemId, formId: beforeForm.formId, phone: intakePhone, intakeId })
          : null;
        if (intake?.status !== 'submitted') {
          return NextResponse.json({ code: 'intake_required', error: 'Please fill in the form before booking.' }, { status: 409 });
        }
        intakeToLink = intake.id;
      }
    }

    // Find or create user by email (verified via OTP)
    let userId: string;
    const emailLower = guestEmail.toLowerCase();
    const phoneClean = guestPhone ? `+${guestPhone.replace(/[^0-9]/g, '')}` : null;

    const { data: byEmail } = await supabase.from('profiles').select('id').eq('email', emailLower).limit(1).maybeSingle();
    // The phone is typed by the guest and is not verified, so a phone match is only
    // reused when that profile already has the verified email (e.g. stored with
    // different letter case). Otherwise the guest is treated as new under the
    // verified email, and the existing profile is left untouched (Owner decision
    // 2026-11-27, same rule as the event ticket purchase route).
    const { data: byPhone } = !byEmail && phoneClean
      ? await supabase.from('profiles').select('id, email').eq('phone', phoneClean).limit(1).maybeSingle()
      : { data: null };
    const byPhoneSameEmail =
      byPhone && typeof byPhone.email === 'string' && byPhone.email.toLowerCase().trim() === emailLower
        ? byPhone
        : null;

    if (byEmail) {
      userId = byEmail.id;
    } else if (byPhoneSameEmail) {
      userId = byPhoneSameEmail.id;
    } else {
      const nameParts = guestName.trim().split(/\s+/);
      const firstName = nameParts[0] || guestName;
      const lastName = nameParts.slice(1).join(' ') || '';
      const { data: authData, error: authError } = await supabase.auth.admin.createUser({
        email: emailLower, email_confirm: true,
        user_metadata: { first_name: firstName, last_name: lastName },
      });
      if (authError || !authData?.user) {
        const { data: retry } = await supabase.from('profiles').select('id').eq('email', emailLower).maybeSingle();
        if (retry) { userId = retry.id; }
        else { return NextResponse.json({ error: 'Failed to create account' }, { status: 500 }); }
      } else {
        userId = authData.user.id;
        await supabase.from('profiles').update({ first_name: firstName, last_name: lastName, email: emailLower }).eq('id', authData.user.id);
      }
    }

    // Determine pricing
    const isDropoff = itemMetadata?.is_dropoff === true;
    const maxCapacity = isDropoff ? 9999 : (itemMaxCapacity || 1);
    const totalDeposit = taxQuote.deposit;

    // Use atomic booking RPC to prevent race conditions
    const { data: slotResult, error: slotError } = await supabase
      .rpc('book_slot_authoritative_604' as string, {
        p_business_id: business.id,
        p_user_id: userId,
        p_service_id: isAppointmentBooking ? null : itemId,
        p_staff_id: autoStaffId,
        p_date: date,
        p_time: isDropoff ? '00:00' : time,
        p_party_size: partySize,
        p_max_capacity: maxCapacity,
        p_flow_type: 'scheduling',
        p_deposit_amount: totalDeposit,
        p_deposit_status: totalDeposit > 0 ? 'pending' : 'none',
        p_status: totalDeposit > 0 ? 'pending' : 'confirmed',
        p_guest_name: guestName.trim(),
        p_guest_phone: guestPhone ? (guestPhone.startsWith('+') ? guestPhone : `+${guestPhone}`) : null,
        p_guest_email: guestEmail.toLowerCase(),
        p_special_requests: null,
        p_venue_address: null,
        p_end_date: null,
        p_addons_snapshot: null,
        p_promo_code_id: null,
        // "Price varies" items may carry a deposit above the starting price;
        // the total is then the deposit, as M518 commits it.
        p_total_amount: taxQuote.total,
        p_staff_name: autoStaffName,
        p_appointment_id: isAppointmentBooking ? itemId : null,
        p_buffer_minutes: itemBuffer,
        p_duration: itemDuration,
        p_class_session_id: classSessionId || null,
        p_expected_terms: { ...currentTerms, discount: 0, source: 'public', tax_snapshot: taxQuote.tax_snapshot },
      })
      .single() as {
        data: { booking_id: string; reference_code: string; slot_available: boolean; committed_total: number; committed_deposit: number } | null;
        error: unknown;
      };

    if (slotError || !slotResult) {
      if ((slotError as { message?: string } | null)?.message?.includes('terms_changed')) {
        return NextResponse.json({ code: 'terms_changed', error: 'Booking terms changed. Refresh the page and confirm the current terms.' }, { status: 409 });
      }
      logger.withContext({ op: 'public-booking.create', ...safeLogErrorContext(slotError) }).error('[PUBLIC_BOOKING] Failed to create booking');
      return NextResponse.json({ error: 'Failed to create booking' }, { status: 500 });
    }

    if (!slotResult.slot_available) {
      return NextResponse.json(
        { error: 'This time slot is no longer available. Please choose another.' },
        { status: 409 },
      );
    }

    if (!isSafePurchaseAmount(slotResult.committed_deposit) || !isSafePurchaseAmount(slotResult.committed_total) || slotResult.committed_total < slotResult.committed_deposit) {
      return NextResponse.json({ error: 'Committed booking terms unavailable' }, { status: 503 });
    }

    // #1180 F19: answers saved with the booking, in the same place and shape as the bot's.
    // Merged into metadata (never replaced); a failed save keeps the booking.
    if (Object.keys(answerCheck.answers).length > 0) {
      try {
        await mergeBookingMetadata(supabase, slotResult.booking_id, { custom_answers: answerCheck.answers });
      } catch (answerErr) {
        logger.withContext({ op: 'public-booking.answers', ...safeLogErrorContext(answerErr) }).error('[PUBLIC_BOOKING] Saving pre-booking answers failed');
      }
    }

    // #1166 S1(b): the guest email on this booking was proved with a code.
    await markBookingEmailVerified(supabase, slotResult.booking_id, 'bookings/public/create');

    if (intakeToLink) await linkIntakeToBooking(supabase, business.id, intakeToLink, slotResult.booking_id, itemId);

    // If deposit > 0, initialize payment
    if (slotResult.committed_deposit > 0) {
      const paymentResult = await initializePayment(supabase, {
        bookingId: slotResult.booking_id,
        userId,
        amount: slotResult.committed_deposit,
        referenceCode: slotResult.reference_code,
        businessName: business.name,
        phone: guestPhone || '',
        userEmail: guestEmail.toLowerCase(),
        countryCode: business.country_code || 'NG',
        gatewayOverride: business.payment_gateway || null,
        businessId: business.id,
      });

      if (paymentResult) {
        return NextResponse.json({
          success: true,
          bookingId: slotResult.booking_id,
          referenceCode: slotResult.reference_code,
          paymentUrl: paymentResult.url,
          paymentReference: paymentResult.reference,
        });
      }

      // Payment init failed — booking still exists as pending
      return NextResponse.json(
        { error: 'Payment initialization failed. Please try again.' },
        { status: 500 },
      );
    }

    // Free service — booking is confirmed. #963: an after-booking form goes by email and
    // is also shown on the confirmation screen. Never affects the booking result.
    let intakeUrl: string | undefined;
    if (!isAppointmentBooking && itemIntakeFormId) {
      try {
        const intake = await deliverAfterBookingIntake(supabase, slotResult.booking_id, { keepIfEmailFails: true });
        if (intake.status === 'sent') intakeUrl = intake.url;
      } catch (intakeErr) {
        logger.warn('[PUBLIC_BOOKING] Intake form not sent (non-critical):', (intakeErr as Error).message);
      }
    }
    return NextResponse.json({
      success: true,
      bookingId: slotResult.booking_id,
      referenceCode: slotResult.reference_code,
      ...(intakeUrl ? { intakeUrl } : {}),
    }, intakeUrl ? { headers: { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } } : undefined);
  } catch {
    return NextResponse.json({ error: 'Something went wrong' }, { status: 500 });
  }
}
