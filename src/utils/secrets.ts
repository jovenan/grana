// Compares secrets without revealing, through timing, how much of a guess is right.
// Hashing first makes both sides the same length.
export async function sameSecret(given: string | undefined, expected: string): Promise<boolean> {
  const digest = async (text: string) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))
  const [a, b] = await Promise.all([digest(given ?? ''), digest(expected)])
  return a.reduce((diff, byte, i) => diff | (byte ^ b[i]), 0) === 0 && given !== undefined
}
