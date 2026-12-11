import { NextResponse, type NextRequest } from 'next/server';
import { sendEmail } from '@/lib/email/client';
import { escText } from '@/lib/email/escape';
import { logger } from '@/lib/logger';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';
import { wrap } from '@/lib/email/layout';

export async function POST(request: NextRequest) {
  try {
    // Stricter per-route limit for contact form (5 req/min)
    const rl = await rateLimitResponseAsync(getRateLimitKey(request, 'contact'), 5, 60_000);
    if (rl) return rl;

    const body = await request.json();
    const { name, email, subject, message } = body;

    if (!name || !email || !message) {
      return NextResponse.json({ error: 'Name, email, and message are required' }, { status: 400 });
    }

    // Basic email validation
    if (typeof email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return NextResponse.json({ error: 'Invalid email address' }, { status: 400 });
    }

    // Input length validation (anti-spam)
    if (name.length > 100 || email.length > 254 || message.length > 5000 || (subject && subject.length > 200)) {
      return NextResponse.json({ error: 'Input too long' }, { status: 400 });
    }

    // Honeypot check — if 'website' field is filled, it's a bot
    if (body.website) {
      // Silently accept but don't send — bot thinks it succeeded
      return NextResponse.json({ success: true });
    }

    // Cloudflare Turnstile verification (enforced when configured)
    const turnstileSecret = process.env.TURNSTILE_SECRET_KEY;
    if (turnstileSecret) {
      if (!body.turnstileToken) {
        return NextResponse.json({ error: 'Verification required. Please complete the check and try again.' }, { status: 403 });
      }
      const verifyRes = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret: turnstileSecret, response: body.turnstileToken }),
        signal: AbortSignal.timeout(5000),
      });
      const turnstileResult = await verifyRes.json();
      if (!turnstileResult.success) {
        return NextResponse.json({ error: 'Bot verification failed. Please try again.' }, { status: 403 });
      }
    }

    const subjectLine = subject ? `[Waaiio Contact] ${subject}` : `[Waaiio Contact] New message from ${name}`;

    await sendEmail({
      to: 'hello@waaiio.com',
      subject: subjectLine,
      // E3: full escaping of the visitor's values (it was '<' only); Waaiio's own inbox, shared
      // layout with no "why you got this" line; same words.
      html: wrap(`
        <h3>New Contact Form Submission</h3>
        <p><strong>Name:</strong> ${escText(name)}</p>
        <p><strong>Email:</strong> ${escText(email)}</p>
        ${subject ? `<p><strong>Subject:</strong> ${escText(subject)}</p>` : ''}
        <hr />
        <p>${escText(message).replace(/\n/g, '<br />')}</p>
      `, { whyLine: 'none' }),
      replyTo: email,
    });

    logger.info(`[CONTACT] Form submitted by ${email} (${name})`);

    return NextResponse.json({ success: true });
  } catch (error) {
    logger.error('[CONTACT] Error:', (error as Error).message);
    return NextResponse.json({ error: 'Failed to send message' }, { status: 500 });
  }
}
