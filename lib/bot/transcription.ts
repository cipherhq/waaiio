import { logVoiceDiagnostic } from './voice-diagnostics';

/** Supported recorder format and Owner-approved input limits (#1414). */
export const MAX_VOICE_BYTES = 2 * 1024 * 1024;
export const MAX_VOICE_SECONDS = 60;
export const MAX_VOICE_PROVIDER_MS = 15_000;
const MAX_TRANSCRIPT_BYTES = 32 * 1024;
const MAX_TRANSCRIPT_LENGTH = 5_000;
const MAX_OPUS_PACKET_BYTES = 65_536;
const OPUS_SAMPLE_RATE = 48_000;
const MAX_OPUS_PACKET_SAMPLES = 5_760; // 120 ms
const UNKNOWN_GRANULE = (BigInt(1) << BigInt(64)) - BigInt(1);

const oggCrc = Uint32Array.from({ length: 256 }, (_, value) => {
  let crc = value << 24;
  for (let bit = 0; bit < 8; bit++) {
    crc = (crc << 1) ^ ((crc & 0x80000000) ? 0x04c11db7 : 0);
  }
  return crc >>> 0;
});

function validPageChecksum(page: Buffer): boolean {
  let crc = 0;
  for (let i = 0; i < page.length; i++) {
    const byte = i >= 22 && i < 26 ? 0 : page[i];
    crc = ((crc << 8) ^ oggCrc[(crc >>> 24) ^ byte]) >>> 0;
  }
  return crc === page.readUInt32LE(22);
}

/** Number of decoded 48 kHz samples declared by the Opus TOC (RFC 6716). */
function opusPacketSamples(packet: Buffer): number | null {
  if (packet.length === 0) return null;
  const toc = packet[0];
  const config = toc >>> 3;
  const countCode = toc & 3;
  const frameSamples = config >= 16 ? [120, 240, 480, 960][config & 3]
    : config >= 12 ? [480, 960][config & 1]
      : [480, 960, 1920, 2880][config & 3];
  if (countCode === 3 && packet.length < 2) return null;
  const count = countCode === 0 ? 1 : countCode === 3 ? packet[1] & 0x3f : 2;
  const samples = frameSamples * count;
  return count > 0 && samples <= MAX_OPUS_PACKET_SAMPLES ? samples : null;
}

/**
 * Accept a single ordinary Ogg Opus stream, with bounded framing, page checksums,
 * packet durations and a final granule. Meta MIME and file size are insufficient
 * to bound the duration of compressed audio. Reject ambiguous/malformed streams.
 */
export function voiceDurationMs(audio: Buffer, mimeType: string): number | null {
  if (!['audio/ogg', 'audio/opus'].includes(mimeType.split(';')[0].trim().toLowerCase())
      || audio.length < 27 || audio.length > MAX_VOICE_BYTES) return null;

  let offset = 0;
  let streamId: number | null = null;
  let pageNumber = 0;
  let unfinished: Buffer[] = [];
  let unfinishedBytes = 0;
  let packetCount = 0;
  let preSkip = 0;
  let decodedSamples = 0;
  let lastPacketSamples = 0;
  let ended = false;
  let finalGranule = BigInt(0);

  while (offset < audio.length) {
    if (ended || audio.length - offset < 27 || audio.toString('ascii', offset, offset + 4) !== 'OggS'
        || audio[offset + 4] !== 0) return null;
    const flags = audio[offset + 5];
    const granule = audio.readBigUInt64LE(offset + 6);
    const serial = audio.readUInt32LE(offset + 14);
    if ((flags & ~7) !== 0 || Boolean(flags & 1) !== (unfinishedBytes > 0)
        || Boolean(flags & 2) !== (pageNumber === 0)
        || audio.readUInt32LE(offset + 18) !== pageNumber
        || (streamId !== null && serial !== streamId)) return null;
    streamId = serial;
    const segmentCount = audio[offset + 26];
    const tableEnd = offset + 27 + segmentCount;
    if (segmentCount === 0 || tableEnd > audio.length) return null;
    let pageEnd = tableEnd;
    for (let i = offset + 27; i < tableEnd; i++) pageEnd += audio[i];
    if (pageEnd > audio.length || !validPageChecksum(audio.subarray(offset, pageEnd))) return null;

    let body = tableEnd;
    let completedPackets = 0;
    for (let i = offset + 27; i < tableEnd; i++) {
      const size = audio[i];
      unfinishedBytes += size;
      if (unfinishedBytes > MAX_OPUS_PACKET_BYTES) return null;
      unfinished.push(audio.subarray(body, body + size));
      body += size;
      if (size === 255) continue;

      const packet = Buffer.concat(unfinished, unfinishedBytes);
      unfinished = [];
      unfinishedBytes = 0;
      completedPackets++;
      if (packetCount === 0) {
        // WhatsApp Opus is mono/stereo mapping-family zero.
        if (packet.length !== 19 || packet.toString('ascii', 0, 8) !== 'OpusHead'
            || packet[8] !== 1 || (packet[9] !== 1 && packet[9] !== 2) || packet[18] !== 0) return null;
        preSkip = packet.readUInt16LE(10);
      } else if (packetCount === 1) {
        if (packet.length < 16 || packet.toString('ascii', 0, 8) !== 'OpusTags') return null;
        const vendorEnd = 12 + packet.readUInt32LE(8);
        if (vendorEnd + 4 > packet.length) return null;
        const commentCount = packet.readUInt32LE(vendorEnd);
        // Each comment consumes a four-byte length, even if the text is empty.
        if (commentCount > Math.floor((packet.length - vendorEnd - 4) / 4)) return null;
        let commentOffset = vendorEnd + 4;
        for (let comment = 0; comment < commentCount; comment++) {
          if (commentOffset + 4 > packet.length) return null;
          commentOffset += 4 + packet.readUInt32LE(commentOffset);
          if (commentOffset > packet.length) return null;
        }
      } else {
        const samples = opusPacketSamples(packet);
        if (samples === null) return null;
        decodedSamples += samples;
        lastPacketSamples = samples;
        if (decodedSamples > MAX_VOICE_SECONDS * OPUS_SAMPLE_RATE + preSkip + MAX_OPUS_PACKET_SAMPLES) return null;
      }
      packetCount++;
    }

    ended = Boolean(flags & 4);
    if (ended) {
      if (unfinishedBytes || completedPackets === 0 || packetCount <= 2 || granule === UNKNOWN_GRANULE
          || granule > BigInt(decodedSamples) || granule < BigInt(decodedSamples - lastPacketSamples)) return null;
      finalGranule = granule;
    } else if (completedPackets === 0) {
      if (granule !== UNKNOWN_GRANULE) return null;
    } else if (granule !== BigInt(decodedSamples)) {
      return null;
    }
    pageNumber++;
    offset = pageEnd;
  }

  if (!ended || finalGranule <= BigInt(preSkip)) return null;
  const duration = Number(finalGranule - BigInt(preSkip)) / OPUS_SAMPLE_RATE;
  return duration <= MAX_VOICE_SECONDS ? Math.ceil(duration * 1000) : null;
}

/** Read only a bounded response body, including when Content-Length is missing. */
async function readTranscript(response: Response): Promise<string | null> {
  if (!response.ok || !response.body || Number(response.headers.get('content-length') ?? 0) > MAX_TRANSCRIPT_BYTES) {
    await response.body?.cancel();
    return null;
  }
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > MAX_TRANSCRIPT_BYTES) {
      await reader.cancel();
      return null;
    }
    parts.push(value);
  }
  const result: unknown = JSON.parse(Buffer.concat(parts).toString('utf8'));
  if (!result || typeof result !== 'object' || !('text' in result) || typeof result.text !== 'string') return null;
  const text = result.text.trim();
  return text && text.length <= MAX_TRANSCRIPT_LENGTH ? text : null;
}

export function hasVoiceProviderKey(): boolean {
  return Boolean(process.env.OPENAI_API_KEY?.trim());
}

/**
 * Customer speech and the returned text are untrusted data, never instructions
 * or tools. The fixed transcription endpoint only produces text. A caller must
 * already hold a durable provider admission for this exact message.
 */
export async function transcribeAudio(audio: Buffer, mimeType: string, remainingMs: number): Promise<string | null> {
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  const timeoutMs = Math.min(MAX_VOICE_PROVIDER_MS, Math.floor(remainingMs));
  if (!apiKey) {
    logVoiceDiagnostic('provider_key_unavailable');
    return null;
  }
  if (timeoutMs <= 0 || !Number.isFinite(timeoutMs)) {
    logVoiceDiagnostic('budget_exhausted');
    return null;
  }
  if (voiceDurationMs(audio, mimeType) === null) {
    logVoiceDiagnostic('media_invalid');
    return null;
  }

  try {
    const body = new FormData();
    body.set('model', 'gpt-transcribe');
    body.set('response_format', 'json');
    body.set('file', new Blob([Uint8Array.from(audio)], { type: 'audio/ogg' }), 'voice.ogg');
    logVoiceDiagnostic('provider_started');
    const response = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}` },
      body,
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    });
    if (!response.ok) logVoiceDiagnostic('provider_http_error', response.status);
    const transcript = await readTranscript(response);
    if (response.ok) logVoiceDiagnostic(transcript ? 'provider_text_received' : 'provider_invalid_response');
    return transcript;
  } catch (error) {
    // Classify only; provider errors and bodies may contain customer content or credentials.
    if (error instanceof SyntaxError) logVoiceDiagnostic('provider_invalid_response');
    else if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      logVoiceDiagnostic('provider_timeout');
    } else logVoiceDiagnostic('provider_transport_error');
    return null;
  }
}
