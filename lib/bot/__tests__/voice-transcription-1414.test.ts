import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_VOICE_BYTES, transcribeAudio, voiceDurationMs } from '../transcription';
import { logVoiceDiagnostic } from '../voice-diagnostics';
import { logger } from '@/lib/logger';
import { STAGING_APP_PROJECT_ID, STAGING_SUPABASE_URL } from '@/lib/staging-test-mode';

import { voiceRecording as recording } from '@/lib/__tests__/helpers/voice-ogg';

const mockProvider = (response: unknown, status = 200) => {
  vi.stubEnv('OPENAI_API_KEY', 'test-only-key');
  const fetch = vi.fn(async () => new Response(JSON.stringify(response), { status, headers: { 'content-type': 'application/json' } }));
  vi.stubGlobal('fetch', fetch);
  return fetch;
};

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('dedicated voice provider (#1414)', () => {
  it('verifies final Ogg granule and actual packet durations, including exact 60-second limit', () => {
    expect(voiceDurationMs(recording(), 'audio/ogg; codecs=opus')).toBe(1000);
    expect(voiceDurationMs(recording(), 'audio/opus')).toBe(1000);
    expect(voiceDurationMs(recording(3000), 'audio/ogg')).toBe(60_000);
    expect(voiceDurationMs(recording(3001), 'audio/ogg')).toBeNull();
    expect(voiceDurationMs(recording(3500, BigInt(48_000)), 'audio/ogg')).toBeNull();
  });
  it('rejects unsupported media, incomplete/missing duration, forged or malformed pages and oversized content', () => {
    const badChecksum = recording(); badChecksum[badChecksum.length - 1] ^= 1;
    for (const buffer of [recording(50, BigInt(48_000), false), recording(50, (BigInt(1) << BigInt(64)) - BigInt(1)), recording(50, BigInt(1)), badChecksum, Buffer.alloc(MAX_VOICE_BYTES + 1), Buffer.from('fake audio')]) {
      expect(voiceDurationMs(buffer, 'audio/ogg')).toBeNull();
    }
    expect(voiceDurationMs(recording(), 'audio/mpeg')).toBeNull();
  });
  it('uses the fixed endpoint, fixed model, multipart media and no tools or language hint; text stays untrusted data', async () => {
    const fetch = mockProvider({ text: '  Book a table for five  ', extra: 'ignored' });
    expect(await transcribeAudio(recording(), 'audio/ogg', 2000)).toBe('Book a table for five');
    expect(fetch).toHaveBeenCalledOnce();
    const [url, options] = (fetch.mock.calls as unknown as [string, RequestInit][])[0];
    expect(url).toBe('https://api.openai.com/v1/audio/transcriptions');
    expect(options.method).toBe('POST');
    expect(options.redirect).toBe('error');
    expect(options.headers).toEqual({ Authorization: 'Bearer test-only-key' });
    const body = options.body as FormData;
    expect(body.get('model')).toBe('gpt-transcribe');
    expect(body.get('response_format')).toBe('json');
    expect(body.get('file')).toMatchObject({ name: 'voice.ogg', type: 'audio/ogg' });
    for (const absent of ['tools', 'tool_choice', 'prompt', 'language']) expect(body.has(absent)).toBe(false);
  });
  it('missing credentials, invalid media and exhausted webhook budget make zero provider requests', async () => {
    const fetch = mockProvider({ text: 'unreachable' });
    vi.stubEnv('OPENAI_API_KEY', '');
    expect(await transcribeAudio(recording(), 'audio/ogg', 1000)).toBeNull();
    vi.stubEnv('OPENAI_API_KEY', 'test-only-key');
    expect(await transcribeAudio(recording(), 'audio/ogg', 0)).toBeNull();
    expect(await transcribeAudio(Buffer.alloc(1), 'audio/ogg', 1000)).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each([{}, { text: 123 }, { text: '   ' }, { text: 'x'.repeat(5001) }, { text: 'x'.repeat(33000) }])('rejects unusable response %j once', async body => {
    const fetch = mockProvider(body);
    expect(await transcribeAudio(recording(), 'audio/ogg', 2000)).toBeNull();
    expect(fetch).toHaveBeenCalledOnce();
  });
  it.each([429, 500])('provider HTTP %d causes one attempt, no sensitive logging', async status => {
    const fetch = mockProvider({ text: 'private transcript and test-only-key' }, status);
    const logging = ['log', 'warn', 'error'].map(method => vi.spyOn(console, method as 'log').mockImplementation(() => {}));
    expect(await transcribeAudio(recording(), 'audio/ogg', 2000)).toBeNull();
    expect(fetch).toHaveBeenCalledOnce();
    for (const spy of logging) expect(JSON.stringify(spy.mock.calls)).not.toMatch(/private transcript|test-only-key/);
  });
  it('a thrown timeout is never retried or logged with the provider error body', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'test-only-key');
    const fetch = vi.fn().mockRejectedValue(new Error('private transcript test-only-key'));
    vi.stubGlobal('fetch', fetch);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await transcribeAudio(recording(), 'audio/ogg', 1)).toBeNull();
    expect(fetch).toHaveBeenCalledOnce();
    expect(log).not.toHaveBeenCalled();
  });
});


describe('voice diagnostics are limited to trusted staging', () => {
  it.each([
    ['production', STAGING_APP_PROJECT_ID, STAGING_SUPABASE_URL],
    [undefined, STAGING_APP_PROJECT_ID, STAGING_SUPABASE_URL],
    ['staging', 'other-project', STAGING_SUPABASE_URL],
    ['staging', STAGING_APP_PROJECT_ID, 'https://other.supabase.co'],
    ['staging', undefined, undefined],
  ])('does not emit diagnostics for environment %s, project %s, database %s', async (environment, project, database) => {
    vi.stubEnv('WAAIIO_ENVIRONMENT', environment);
    vi.stubEnv('NEXT_PUBLIC_WAAIIO_ENVIRONMENT', 'staging');
    vi.stubEnv('VERCEL_PROJECT_ID', project);
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', database);
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const fetch = mockProvider({ text: 'private speech' }, 401);
    expect(await transcribeAudio(recording(), 'audio/ogg', 1000)).toBeNull();
    expect(fetch).toHaveBeenCalledOnce();
    expect(info).not.toHaveBeenCalled();
  });

  it('accepts only fixed events and valid numerical HTTP statuses on trusted staging', () => {
    vi.stubEnv('WAAIIO_ENVIRONMENT', 'staging');
    vi.stubEnv('VERCEL_PROJECT_ID', STAGING_APP_PROJECT_ID);
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', STAGING_SUPABASE_URL);
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    logVoiceDiagnostic('provider_http_error', 401);
    for (const invalid of ['private-token', 999, -1, 401.5, NaN, Infinity, { secret: 'private-token' }]) {
      logVoiceDiagnostic('provider_http_error', invalid as number);
    }
    logVoiceDiagnostic('private-transcript' as Parameters<typeof logVoiceDiagnostic>[0], 401);
    logVoiceDiagnostic('provider_started', 401);
    expect(info.mock.calls).toEqual([
      ['[VOICE-DIAGNOSTIC]', 'provider_http_error', 401],
      ...Array.from({ length: 7 }, () => ['[VOICE-DIAGNOSTIC]', 'provider_http_error']),
      ['[VOICE-DIAGNOSTIC]', 'provider_started'],
    ]);
  });

  it.each([
    [() => new Response('private-token', { status: 401 }), 'provider_http_error', 401],
    [() => new Response('private-token'), 'provider_invalid_response', undefined],
    [() => new Response(JSON.stringify({ text: '' })), 'provider_invalid_response', undefined],
    [() => { throw new DOMException('private-token', 'TimeoutError'); }, 'provider_timeout', undefined],
    [() => { throw new Error('private-token'); }, 'provider_transport_error', undefined],
  ])('classifies provider failures without persisting any provider error or response', async (response, event, status) => {
    vi.stubEnv('WAAIIO_ENVIRONMENT', 'staging');
    vi.stubEnv('VERCEL_PROJECT_ID', STAGING_APP_PROJECT_ID);
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', STAGING_SUPABASE_URL);
    vi.stubEnv('OPENAI_API_KEY', 'private-token');
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const fetch = vi.fn(async () => response());
    vi.stubGlobal('fetch', fetch);
    expect(await transcribeAudio(recording(), 'audio/ogg', 1000)).toBeNull();
    expect(fetch).toHaveBeenCalledOnce();
    expect(info.mock.calls).toEqual([
      ['[VOICE-DIAGNOSTIC]', 'provider_started'],
      status === undefined ? ['[VOICE-DIAGNOSTIC]', event] : ['[VOICE-DIAGNOSTIC]', event, status],
    ]);
  });

  it('reports key, budget and format rejection without contacting the provider', async () => {
    vi.stubEnv('WAAIIO_ENVIRONMENT', 'staging');
    vi.stubEnv('VERCEL_PROJECT_ID', STAGING_APP_PROJECT_ID);
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', STAGING_SUPABASE_URL);
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const fetch = mockProvider({ text: 'private-transcript' });
    vi.stubEnv('OPENAI_API_KEY', '');
    expect(await transcribeAudio(recording(), 'audio/ogg', 1000)).toBeNull();
    vi.stubEnv('OPENAI_API_KEY', 'private-key');
    expect(await transcribeAudio(recording(), 'audio/ogg', 0)).toBeNull();
    expect(await transcribeAudio(Buffer.from('private-audio'), 'private-mime', 1000)).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    expect(info.mock.calls).toEqual([
      ['[VOICE-DIAGNOSTIC]', 'provider_key_unavailable'],
      ['[VOICE-DIAGNOSTIC]', 'budget_exhausted'],
      ['[VOICE-DIAGNOSTIC]', 'media_invalid'],
    ]);
  });
});
