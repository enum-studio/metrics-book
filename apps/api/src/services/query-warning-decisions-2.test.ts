import { expect, it } from "vitest";
import {
  decideWarningHalf,
  decisionDigest,
} from "../../test/warning-decisions.js";

// Half 2 of 2: the candidates whose SHA-256 starts with an odd byte. With
// the other half's counts these sum to 11,255 decisions, 6,872 reaching,
// 4,383 not, and 9,085 warnings, and their rows together hash to the single
// sweep's digest,
// 1a962b0cfaf809f1b1fb78973091f9417b769da2a276306065641828a7ff8042.
it("pins the template warning decisions and candidates of the odd hash half", async () => {
  const { decisions, warned } = await decideWarningHalf(1);
  expect(decisions).toHaveLength(5_573);
  expect(decisions.filter((row) => row[3])).toHaveLength(3_433);
  expect(decisions.filter((row) => !row[3])).toHaveLength(2_140);
  // Numeric warnings need execution, nonempty rows and repeated non-null values.
  expect(warned).toHaveLength(4_432);
  expect(decisionDigest(decisions)).toBe(
    "7ea408406e158f74d5c5a3887179d07d8bc1576bc256a09fdacf652a869b7b23",
  );
}, 1_800_000);
