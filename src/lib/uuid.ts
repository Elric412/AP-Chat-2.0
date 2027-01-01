/** UUIDv7 generator — time-sortable unique identifiers */
let lastMs = 0;
let seq = 0;

export function uuidv7(): string {
  const now = Date.now();
  // Ids minted inside the same millisecond (or after a backwards clock step)
  // used to differ only by their random tail, so they did not sort in creation
  // order. Keep the timestamp and bump a 12-bit counter instead; exhausting it
  // borrows the next millisecond rather than reusing a value.
  if (now > lastMs) {
    lastMs = now;
    seq = 0;
  } else if (seq === 0xfff) {
    lastMs += 1;
    seq = 0;
  } else {
    seq += 1;
  }

  const timeHex = lastMs.toString(16).padStart(12, '0');
  const randomBytes = new Uint8Array(10);
  crypto.getRandomValues(randomBytes);

  // Set version 7, with the top 4 bits of the counter in the low nibble
  randomBytes[0] = 0x70 | (seq >> 8);
  // Remaining 8 counter bits
  randomBytes[1] = seq & 0xff;
  // Set variant to 10xx
  randomBytes[2] = (randomBytes[2] & 0x3f) | 0x80;

  const hexParts = Array.from(randomBytes).map((b) => b.toString(16).padStart(2, '0'));

  return [
    timeHex.slice(0, 8),
    timeHex.slice(8, 12),
    hexParts.slice(0, 2).join(''),
    hexParts.slice(2, 4).join(''),
    hexParts.slice(4).join(''),
  ].join('-');
}
