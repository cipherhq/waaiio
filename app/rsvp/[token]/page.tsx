'use client';

import { useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { rsvpPrefillText } from '@/lib/whatsapp/prefill-messages';
import { currentAnswers, validateAnswers, type PartyQuestion, type PartyAnswers } from '@/lib/parties/rsvp-questions';

interface EventOrPartyDetails {
  id: string;
  name: string;
  description: string | null;
  date: string;
  time: string | null;
  venue: string | null;
  image_url: string | null;
  allow_plus_ones: boolean;
  max_plus_ones: number | null;
  ask_dietary: boolean;
  invite_message: string | null;
  dress_code?: string | null;
  question_definitions?: PartyQuestion[];
  question_revision?: number;
  businesses: {
    name: string;
    slug: string;
  };
}

interface InviteData {
  id: string;
  invite_token: string;
  guest_phone: string;
  guest_name: string | null;
  status: 'pending' | 'accepted' | 'maybe' | 'declined';
  plus_ones: number;
  dietary_notes: string | null;
  custom_answers?: PartyAnswers;
  saved_question_snapshot?: PartyQuestion[];
  saved_answer_revision?: number;
  events: EventOrPartyDetails | null;
  parties: EventOrPartyDetails | null;
}

type PageState = 'loading' | 'not_found' | 'rsvp_form' | 'already_responded' | 'submitting' | 'done';

export default function RSVPPage() {
  const { token } = useParams();
  const [state, setState] = useState<PageState>('loading');
  const [invite, setInvite] = useState<InviteData | null>(null);

  // RSVP form state
  const [response, setResponse] = useState<'accepted' | 'maybe' | 'declined' | ''>('');
  const [plusOnes, setPlusOnes] = useState(0);
  const [dietary, setDietary] = useState('');
  const [answers, setAnswers] = useState<PartyAnswers>({});
  const [error, setError] = useState('');
  const [waNumber, setWaNumber] = useState('');

  useEffect(() => {
    async function load() {
      try {
        const res = await fetch(`/api/rsvp/${token}`);
        if (!res.ok) {
          setState('not_found');
          return;
        }

        const { invite: inviteData, wa_number } = await res.json() as { invite: InviteData; wa_number?: string };

        if (!inviteData || (!inviteData.events && !inviteData.parties)) {
          setState('not_found');
          return;
        }

        setInvite(inviteData);
        setWaNumber(wa_number || '');
        setPlusOnes(inviteData.plus_ones || 0);
        setDietary(inviteData.dietary_notes || '');
        // #1005 PR 3a: the bot's "Yes" link pre-selects Yes for a guest who has not answered yet.
        const preselectYes = inviteData.status === 'pending' && new URLSearchParams(window.location.search).get('rsvp') === 'yes';
        setResponse(inviteData.status === 'pending' ? (preselectYes ? 'accepted' : '') : inviteData.status);
        setAnswers(currentAnswers(inviteData.parties?.question_definitions || [], inviteData.custom_answers || {}));

        if (inviteData.status !== 'pending') {
          setState('already_responded');
        } else {
          setState('rsvp_form');
        }
      } catch {
        setState('not_found');
      }
    }

    if (token) load();
  }, [token]);

  async function handleSubmit() {
    if (!response || !invite) return;
    setError('');
    try { if (invite.parties && response === 'accepted') validateAnswers(invite.parties.question_definitions || [], answers); }
    catch (e) { setError(e instanceof Error ? e.message : 'Check your answers.'); return; }
    setState('submitting');

    try {
      const res = await fetch(`/api/rsvp/${token}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          status: response,
          plus_ones: response === 'accepted' ? plusOnes : 0,
          dietary_notes: dietary.trim() || null,
          ...(invite.parties ? { answers, revision: invite.parties.question_revision } : {}),
        }),
      });

      const result = await res.json();
      if (!res.ok) {
        setError(result.error || 'Unable to save your response.');
        if (result.stale) {
          const fresh = await fetch(`/api/rsvp/${token}`);
          if (fresh.ok) { const data = await fresh.json(); setInvite(data.invite); setAnswers(currentAnswers(data.invite.parties?.question_definitions || [], answers)); }
        }
        setState('rsvp_form');
        return;
      }

      // Update local state
      setInvite({ ...invite, ...(result.saved || { status: response, plus_ones: response === 'accepted' ? plusOnes : 0 }) });
      setState('done');
    } catch {
      setError('Unable to save your response. Please retry.');
      setState('rsvp_form');
    }
  }

  // Build Google Calendar URL
  function buildGoogleCalendarUrl(ev: EventOrPartyDetails) {
    const formatCalDate = (dateStr: string, timeStr: string | null) => {
      // Format as YYYYMMDDTHHMMSS (no dashes/colons)
      const d = dateStr.replace(/-/g, '');
      if (timeStr) {
        const t = timeStr.replace(/:/g, '').padEnd(6, '0'); // HH:MM -> HHMMSS
        return `${d}T${t}`;
      }
      return d;
    };

    const start = formatCalDate(ev.date, ev.time);
    // End time: use end_time if available (from party), otherwise 2 hours after start, otherwise next day
    const endTime = ('end_time' in ev && (ev as any).end_time) ? (ev as any).end_time : null;
    let end: string;
    if (endTime) {
      end = formatCalDate(ev.date, endTime);
    } else if (ev.time) {
      // Default to 2 hours after start
      const [h, m] = ev.time.split(':').map(Number);
      const endH = String((h + 2) % 24).padStart(2, '0');
      const endM = String(m).padStart(2, '0');
      end = formatCalDate(ev.date, `${endH}:${endM}`);
    } else {
      // All-day event: next day
      const dt = new Date(ev.date + 'T00:00');
      dt.setDate(dt.getDate() + 1);
      end = dt.toISOString().slice(0, 10).replace(/-/g, '');
    }

    const params = new URLSearchParams({
      action: 'TEMPLATE',
      text: ev.name,
      dates: `${start}/${end}`,
    });
    if (ev.venue) params.set('location', ev.venue);
    if (ev.description) params.set('details', ev.description);

    return `https://calendar.google.com/calendar/render?${params.toString()}`;
  }

  // Build .ics data URI for Apple Calendar
  function buildIcsDataUri(ev: EventOrPartyDetails) {
    const formatIcsDate = (dateStr: string, timeStr: string | null) => {
      const d = dateStr.replace(/-/g, '');
      if (timeStr) {
        const t = timeStr.replace(/:/g, '').padEnd(6, '0');
        return `${d}T${t}`;
      }
      return d;
    };

    const start = formatIcsDate(ev.date, ev.time);
    const endTime = ('end_time' in ev && (ev as any).end_time) ? (ev as any).end_time : null;
    let end: string;
    if (endTime) {
      end = formatIcsDate(ev.date, endTime);
    } else if (ev.time) {
      const [h, m] = ev.time.split(':').map(Number);
      const endH = String((h + 2) % 24).padStart(2, '0');
      const endM = String(m).padStart(2, '0');
      end = formatIcsDate(ev.date, `${endH}:${endM}`);
    } else {
      const dt = new Date(ev.date + 'T00:00');
      dt.setDate(dt.getDate() + 1);
      end = dt.toISOString().slice(0, 10).replace(/-/g, '');
    }

    const escapeIcs = (s: string) => s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n');

    const lines = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Waaiio//Party//EN',
      'BEGIN:VEVENT',
      `DTSTART:${start}`,
      `DTEND:${end}`,
      `SUMMARY:${escapeIcs(ev.name)}`,
      ev.venue ? `LOCATION:${escapeIcs(ev.venue)}` : '',
      ev.description ? `DESCRIPTION:${escapeIcs(ev.description)}` : '',
      'END:VEVENT',
      'END:VCALENDAR',
    ].filter(Boolean).join('\r\n');

    return `data:text/calendar;charset=utf-8,${encodeURIComponent(lines)}`;
  }

  // Format date/time
  function formatDate(dateStr: string, timeStr: string | null) {
    let date = dateStr;
    try {
      date = new Date(dateStr + 'T00:00').toLocaleDateString('en-GB', {
        weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
      });
    } catch { /* keep raw */ }

    let time = timeStr || '';
    if (time) {
      try {
        const [h, m] = time.split(':');
        const dt = new Date();
        dt.setHours(parseInt(h, 10), parseInt(m, 10));
        time = dt.toLocaleTimeString('en-GB', { hour: 'numeric', minute: '2-digit' });
      } catch { /* keep raw */ }
    }

    return time ? `${date} at ${time}` : date;
  }

  if (state === 'loading') {
    return (
      <div className="flex min-h-screen items-center justify-center bg-gradient-to-br from-brand-50 to-pink-50">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-brand border-t-transparent" />
      </div>
    );
  }

  if (state === 'not_found') {
    return (
      <div className="flex min-h-screen items-center justify-center bg-gradient-to-br from-brand-50 to-pink-50 px-4">
        <div className="max-w-sm text-center">
          <div className="text-5xl mb-4">🔍</div>
          <h1 className="text-2xl font-bold text-gray-900">Invite Not Found</h1>
          <p className="mt-2 text-sm text-gray-600">
            This invite link is invalid or has expired. Please check with the host.
          </p>
        </div>
      </div>
    );
  }

  if (!invite) return null;

  // Use party details if available, otherwise event details
  const event = invite.parties || invite.events!;
  const businessName = event.businesses.name;
  const dateLabel = formatDate(event.date, event.time);
  const dressCode = ('dress_code' in event) ? (event as EventOrPartyDetails).dress_code : null;

  const savedAnswersView = invite.parties && !!invite.saved_question_snapshot?.length && <section aria-label="Your saved answers" className="mt-4 rounded border bg-white p-4 text-sm">
    <h2 className="font-semibold">Your saved answers</h2>
    {invite.saved_answer_revision !== invite.parties.question_revision && <p>These answers belong to an earlier version of the questions.</p>}
    <dl>{invite.saved_question_snapshot.map(q => <div key={q.id} className="mt-2"><dt>{q.label}</dt><dd>{typeof invite.custom_answers?.[q.id] === 'boolean' ? (invite.custom_answers[q.id] ? 'Yes' : 'No') : q.options?.find(o => o.id === invite.custom_answers?.[q.id])?.label || invite.custom_answers?.[q.id] || 'Not answered'}</dd></div>)}</dl>
  </section>;

  // Already responded
  if (state === 'already_responded') {
    const statusMessages: Record<string, { emoji: string; title: string; desc: string }> = {
      accepted: { emoji: '✅', title: "You're confirmed!", desc: `See you at ${event.name}!` },
      maybe: { emoji: '🤔', title: 'You said maybe', desc: 'Let the host know when you decide!' },
      declined: { emoji: '😔', title: "You can't make it", desc: 'Maybe next time!' },
    };
    const msg = statusMessages[invite.status] || statusMessages.declined;

    return (
      <div className="flex min-h-screen flex-col gap-4 items-center justify-center bg-gradient-to-br from-brand-50 to-pink-50 px-4">
        {invite.parties && <div><button type="button" onClick={() => setState('rsvp_form')} className="rounded border p-3">Change response</button>{savedAnswersView}</div>}

        <div className="w-full max-w-md rounded-2xl bg-white p-8 shadow-xl text-center">
          <div className="text-5xl mb-4">{msg.emoji}</div>
          <h1 className="text-2xl font-bold text-gray-900">{msg.title}</h1>
          <p className="mt-2 text-gray-600">{msg.desc}</p>

          <div className="mt-6 rounded-xl bg-gray-50 p-4 text-left">
            <h3 className="font-semibold text-gray-900">{event.name}</h3>
            <p className="mt-1 text-sm text-gray-600">📅 {dateLabel}</p>
            {event.venue && <p className="text-sm text-gray-600">📍 {event.venue}</p>}
            {invite.status === 'accepted' && invite.plus_ones > 0 && (
              <p className="text-sm text-gray-600">👥 {1 + invite.plus_ones} guests</p>
            )}
          </div>

          {/* Calendar & Map links */}
          <div className="mt-6 flex flex-wrap justify-center gap-2">
            <a
              href={buildGoogleCalendarUrl(event)}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-2 rounded-xl border border-gray-200 px-4 py-2.5 text-sm font-medium text-gray-700 hover:bg-gray-50"
            >
              <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" /></svg>
              Google Calendar
            </a>
            <a
              href={buildIcsDataUri(event)}
              download={`${event.name.replace(/[^a-zA-Z0-9]/g, '-')}.ics`}
              className="inline-flex items-center gap-2 rounded-xl border border-gray-200 px-4 py-2.5 text-sm font-medium text-gray-700 hover:bg-gray-50"
            >
              <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 10v6m0 0l-3-3m3 3l3-3m2 8H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" /></svg>
              Apple Calendar
            </a>
            {event.venue && (
              <a
                href={`https://maps.google.com/?q=${encodeURIComponent(event.venue)}`}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-2 rounded-xl border border-gray-200 px-4 py-2.5 text-sm font-medium text-gray-700 hover:bg-gray-50"
              >
                <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17.657 16.657L13.414 20.9a1.998 1.998 0 01-2.827 0l-4.244-4.243a8 8 0 1111.314 0z" /><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 11a3 3 0 11-6 0 3 3 0 016 0z" /></svg>
                View Map
              </a>
            )}
          </div>

          <a
            href={`https://wa.me/?text=${encodeURIComponent(`I'm going to ${event.name}! 🎉`)}`}
            target="_blank"
            rel="noopener noreferrer"
            className="mt-4 inline-flex items-center gap-2 rounded-xl bg-whatsapp px-6 py-3 text-sm font-semibold text-white hover:bg-whatsapp/85"
          >
            <svg className="h-5 w-5" fill="currentColor" viewBox="0 0 24 24">
              <path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.489-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.489.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347z M12 2C6.477 2 2 6.477 2 12c0 1.89.525 3.66 1.438 5.168L2 22l4.832-1.438A9.955 9.955 0 0012 22c5.523 0 10-4.477 10-10S17.523 2 12 2z"/>
            </svg>
            Share on WhatsApp
          </a>

          <p className="mt-4 text-xs text-gray-400">Hosted by {businessName}</p>
        </div>
      </div>
    );
  }

  // Done state (just submitted)
  if (state === 'done') {
    const isAccepted = invite.status === 'accepted';
    const isMaybe = invite.status === 'maybe';

    return (
      <div className="flex min-h-screen flex-col gap-4 items-center justify-center bg-gradient-to-br from-brand-50 to-pink-50 px-4">
        {savedAnswersView}

        <div className="w-full max-w-md rounded-2xl bg-white p-8 shadow-xl text-center">
          <div className="text-5xl mb-4">{isAccepted ? '🎉' : isMaybe ? '🤔' : '🙏'}</div>
          <h1 className="text-2xl font-bold text-gray-900">
            {isAccepted ? "You're confirmed!" : isMaybe ? 'Got it! Maybe.' : 'Thanks for letting us know'}
          </h1>
          <p className="mt-2 text-gray-600">
            {isAccepted
              ? `See you at ${event.name}! We'll send a reminder before the event.`
              : isMaybe
                ? "We'll check back with you closer to the date."
                : 'Sorry to miss you! Maybe next time.'
            }
          </p>

          {isAccepted && (
            <div className="mt-6 rounded-xl bg-gray-50 p-4 text-left">
              <h3 className="font-semibold text-gray-900">{event.name}</h3>
              <p className="mt-1 text-sm text-gray-600">📅 {dateLabel}</p>
              {event.venue && <p className="text-sm text-gray-600">📍 {event.venue}</p>}
              {plusOnes > 0 && <p className="text-sm text-gray-600">👥 {1 + plusOnes} guests</p>}
            </div>
          )}

          {/* Calendar & Map links */}
          {isAccepted && (
            <div className="mt-6 flex flex-wrap justify-center gap-2">
              <a
                href={buildGoogleCalendarUrl(event)}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-2 rounded-xl border border-gray-200 px-4 py-2.5 text-sm font-medium text-gray-700 hover:bg-gray-50"
              >
                <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" /></svg>
                Google Calendar
              </a>
              <a
                href={buildIcsDataUri(event)}
                download={`${event.name.replace(/[^a-zA-Z0-9]/g, '-')}.ics`}
                className="inline-flex items-center gap-2 rounded-xl border border-gray-200 px-4 py-2.5 text-sm font-medium text-gray-700 hover:bg-gray-50"
              >
                <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 10v6m0 0l-3-3m3 3l3-3m2 8H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" /></svg>
                Apple Calendar
              </a>
              {event.venue && (
                <a
                  href={`https://maps.google.com/?q=${encodeURIComponent(event.venue)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-2 rounded-xl border border-gray-200 px-4 py-2.5 text-sm font-medium text-gray-700 hover:bg-gray-50"
                >
                  <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17.657 16.657L13.414 20.9a1.998 1.998 0 01-2.827 0l-4.244-4.243a8 8 0 1111.314 0z" /><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 11a3 3 0 11-6 0 3 3 0 016 0z" /></svg>
                  View Map
                </a>
              )}
            </div>
          )}

          {/* WhatsApp deep link to business bot */}
          {waNumber && (
            <a
              href={`https://wa.me/${waNumber}?text=${encodeURIComponent(rsvpPrefillText(event.name, String(token)))}`}
              target="_blank"
              rel="noopener noreferrer"
              className="mt-4 inline-flex items-center gap-2 rounded-xl bg-whatsapp px-6 py-3 text-sm font-semibold text-white hover:bg-whatsapp/85"
            >
              <svg className="h-5 w-5" fill="currentColor" viewBox="0 0 24 24">
                <path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.489-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.489.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347z M12 2C6.477 2 2 6.477 2 12c0 1.89.525 3.66 1.438 5.168L2 22l4.832-1.438A9.955 9.955 0 0012 22c5.523 0 10-4.477 10-10S17.523 2 12 2z"/>
              </svg>
              Open in WhatsApp
            </a>
          )}

          <p className="mt-4 text-xs text-gray-400">Hosted by {businessName}</p>
        </div>
      </div>
    );
  }

  // RSVP form
  return (
    <div className="flex min-h-screen items-center justify-center bg-gradient-to-br from-brand-50 to-pink-50 px-4 py-8">
      <div className="w-full max-w-md">
        {/* Event card */}
        <div className="rounded-2xl bg-white shadow-xl overflow-hidden">
          {/* Event flyer — full image */}
          {event.image_url && (
            <div className="bg-gray-200">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={event.image_url}
                alt={event.name}
                className="w-full"
              />
            </div>
          )}

          <div className="p-6">
            <div className="text-center">
              <p className="text-sm font-medium text-brand-600">You&apos;re Invited!</p>
              <h1 className="mt-2 text-2xl font-bold text-gray-900">{event.name}</h1>
            </div>

            <div className="mt-4 space-y-2">
              <div className="flex items-center gap-3 text-sm text-gray-600">
                <span className="text-lg">📅</span>
                <span>{dateLabel}</span>
              </div>
              {event.venue && (
                <div className="flex items-center gap-3 text-sm text-gray-600">
                  <span className="text-lg">📍</span>
                  <span>{event.venue}</span>
                </div>
              )}
              {dressCode && (
                <div className="flex items-center gap-3 text-sm text-gray-600">
                  <span className="text-lg">👔</span>
                  <span>Dress code: {dressCode}</span>
                </div>
              )}
            </div>

            {event.description && (
              <p className="mt-4 text-sm text-gray-600 leading-relaxed">{event.description}</p>
            )}

            {event.invite_message && (
              <p className="mt-3 text-sm italic text-gray-500">{event.invite_message}</p>
            )}

            {/* RSVP buttons */}
            <div className="mt-6 space-y-3">
              <p className="text-sm font-semibold text-gray-900">Will you be attending?</p>

              <div className="grid grid-cols-3 gap-2">
                <button
                  onClick={() => setResponse('accepted')}
                  className={`rounded-xl py-3 text-sm font-medium transition ${
                    response === 'accepted'
                      ? 'bg-green-500 text-white shadow-md'
                      : 'bg-green-50 text-green-700 hover:bg-green-100'
                  }`}
                >
                  Yes!
                </button>
                <button
                  onClick={() => setResponse('maybe')}
                  className={`rounded-xl py-3 text-sm font-medium transition ${
                    response === 'maybe'
                      ? 'bg-amber-500 text-white shadow-md'
                      : 'bg-amber-50 text-amber-700 hover:bg-amber-100'
                  }`}
                >
                  Maybe
                </button>
                <button
                  onClick={() => setResponse('declined')}
                  className={`rounded-xl py-3 text-sm font-medium transition ${
                    response === 'declined'
                      ? 'bg-red-500 text-white shadow-md'
                      : 'bg-red-50 text-red-700 hover:bg-red-100'
                  }`}
                >
                  Can&apos;t go
                </button>
              </div>

              {/* Plus ones (only if accepted and allowed) */}
              {response === 'accepted' && event.allow_plus_ones && (
                <div className="mt-4">
                  <label className="block text-sm font-medium text-gray-700">
                    How many guests including you?
                  </label>
                  <div className="mt-2 flex gap-2">
                    {Array.from({ length: Math.min(4, (event.max_plus_ones || 3) + 1) }, (_, i) => i).map(n => (
                      <button
                        key={n}
                        onClick={() => setPlusOnes(n)}
                        className={`flex-1 rounded-lg py-2 text-sm font-medium transition ${
                          plusOnes === n
                            ? 'bg-brand text-white'
                            : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
                        }`}
                      >
                        {n === 0 ? 'Just me' : `${n + 1}`}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Dietary (only if accepted and asked) */}
              {response === 'accepted' && event.ask_dietary && (
                <div className="mt-4">
                  <label className="block text-sm font-medium text-gray-700">
                    Dietary requirements
                  </label>
                  <input
                    type="text"
                    value={dietary}
                    onChange={e => setDietary(e.target.value)}
                    placeholder="e.g. Vegetarian, no nuts"
                    className="mt-1 w-full rounded-lg border border-gray-200 px-3 py-2.5 text-sm outline-none focus:border-brand"
                  />
                </div>
              )}

              {response === 'accepted' && invite.parties?.question_definitions?.map(q => <div className="mt-4" key={q.id}>
                <label htmlFor={`question-${q.id}`} className="block text-sm font-medium">{q.label}{q.required ? ' *' : ' (optional)'}</label>
                {q.type === 'short_text' ? <input id={`question-${q.id}`} className="mt-1 w-full rounded border p-2" maxLength={500} value={String(answers[q.id] ?? '')} onChange={e => setAnswers(old => ({ ...old, [q.id]: e.target.value }))} /> :
                  <select id={`question-${q.id}`} className="mt-1 w-full rounded border p-2" value={String(answers[q.id] ?? '')} onChange={e => setAnswers(old => { const next = { ...old }; if (!e.target.value) delete next[q.id]; else next[q.id] = q.type === 'yes_no' ? e.target.value === 'true' : e.target.value; return next; })}>
                    <option value="">Choose an answer</option>{q.type === 'yes_no' ? <><option value="true">Yes</option><option value="false">No</option></> : q.options?.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
                  </select>}
              </div>)}
              {error && <p role="alert" className="mt-3 text-sm text-red-600">{error}</p>}
              {/* Submit */}
              {response && (
                <button
                  onClick={handleSubmit}
                  disabled={state === 'submitting'}
                  className="mt-4 w-full rounded-xl bg-brand-600 py-3 text-sm font-semibold text-white shadow-lg hover:bg-brand-700 disabled:opacity-50 transition"
                >
                  {state === 'submitting' ? 'Submitting...' : 'Confirm RSVP'}
                </button>
              )}
            </div>
          </div>

          <div className="border-t border-gray-100 px-6 py-4 text-center">
            <p className="text-xs text-gray-400">Hosted by {businessName}</p>
          </div>
        </div>
      </div>
    </div>
  );
}
