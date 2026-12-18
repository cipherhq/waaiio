import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_VOICE_BYTES, transcribeAudio, voiceDurationMs } from '../transcription';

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
