/** Amounts are decimal text, such as "310.00", and are added in whole cents. */
export function cents(amount: string): bigint {
  const [, whole, part = ""] =
    /^(\d{1,12})(?:\.(\d{1,2}))?$/u.exec(amount) ?? [];
  if (whole === undefined) throw new Error(`Not an amount: ${amount}`);
  return BigInt(whole) * 100n + BigInt(part.padEnd(2, "0"));
}

export const decimal = (value: bigint): string =>
  `${String(value / 100n)}.${String(value % 100n).padStart(2, "0")}`;
