/** Structural Ogg Opus fixture, never sent to a real provider. */
function page(sequence: number, flags: number, granule: bigint, packets: Buffer[]): Buffer {
  const bytes = Buffer.concat(packets);
  const result = Buffer.alloc(27 + packets.length + bytes.length);
  result.write('OggS');
  result[5] = flags;
  result.writeBigUInt64LE(granule, 6);
  result.writeUInt32LE(42, 14);
  result.writeUInt32LE(sequence, 18);
  result[26] = packets.length;
  packets.forEach((packet, i) => { result[27 + i] = packet.length; });
  bytes.copy(result, 27 + packets.length);
  let crc = 0;
  for (const byte of result) {
    crc ^= byte << 24;
    for (let bit = 0; bit < 8; bit++) crc = (crc << 1) ^ ((crc & 0x80000000) ? 0x04c11db7 : 0);
  }
  result.writeUInt32LE(crc >>> 0, 22);
  return result;
}

export function voiceRecording(packets = 50, finalGranule = BigInt(packets * 960), finalEos = true): Buffer {
  const head = Buffer.alloc(19);
  head.write('OpusHead'); head[8] = 1; head[9] = 1;
  head.writeUInt32LE(48_000, 12);
  const tags = Buffer.alloc(16); tags.write('OpusTags');
  const pages = [page(0, 2, BigInt(0), [head]), page(1, 0, BigInt(0), [tags])];
  for (let i = 0; i < packets; i += 200) {
    const end = Math.min(i + 200, packets);
    const last = end === packets;
    pages.push(page(pages.length, last && finalEos ? 4 : 0,
      last ? finalGranule : BigInt(end * 960), Array.from({ length: end - i }, () => Buffer.from([0xf8, 0xff, 0xfe]))));
  }
  return Buffer.concat(pages);
}
