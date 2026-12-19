import { Hash } from 'fast-sha256';

/** Standard SHA-256 state: exactly eight words and an external byte count.
 * Only save block-aligned states, so no plaintext tail is ever persisted. */
export function restoreHash(offset: number, state: string | null): Hash {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset % 64 !== 0) throw new Error('Invalid Verify hash checkpoint');
  const hash = new Hash();
  if (offset === 0 && state == null) return hash;
  if (!state || !/^[0-9a-f]{64}$/.test(state)) throw new Error('Invalid Verify hash checkpoint');
  const words = new Uint32Array(8);
  for (let i = 0; i < words.length; i++) words[i] = parseInt(state.slice(i * 8, i * 8 + 8), 16);
  hash._restoreState(words, offset);
  words.fill(0);
  return hash;
}

export function saveHash(hash: Hash, offset: number): string {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset % 64 !== 0) throw new Error('Verify hash checkpoint must be block aligned');
  const words = new Uint32Array(8);
  hash._saveState(words);
  const state = Array.from(words, word => word.toString(16).padStart(8, '0')).join('');
  words.fill(0);
  return state;
}
