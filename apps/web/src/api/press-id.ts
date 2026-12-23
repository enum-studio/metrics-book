/**
 * The id of one press, which the api holds so that a write is sent once: the
 * same id with the same values again answers with the first send. Not
 * crypto.randomUUID, which a page served over plain http does not have.
 */
export function pressId(): string {
  const hex = Array.from(
    crypto.getRandomValues(new Uint8Array(16)),
    (byte, at) =>
      // The version and the variant of a random UUID.
      (at === 6 ? (byte & 0x0f) | 0x40 : at === 8 ? (byte & 0x3f) | 0x80 : byte)
        .toString(16)
        .padStart(2, "0"),
  ).join("");
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-");
}
