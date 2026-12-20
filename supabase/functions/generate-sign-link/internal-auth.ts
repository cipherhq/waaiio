/** Check the internal Bearer token with a Deno-compatible byte comparison. */
export function hasInternalBearerToken(authorization: string | null, secret: string | undefined): boolean {
  if (!secret || !authorization) return false;
  const match = /^Bearer\s+(.+)$/i.exec(authorization);
  if (!match) return false;

  const encoder = new TextEncoder();
  const actual = encoder.encode(match[1]);
  const expected = encoder.encode(secret);
  if (actual.length !== expected.length) return false;

  let difference = 0;
  for (let index = 0; index < actual.length; index++) {
    difference |= actual[index] ^ expected[index];
  }
  return difference === 0;
}
