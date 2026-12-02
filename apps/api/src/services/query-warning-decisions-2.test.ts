import { expect, it } from "vitest";
import {
  compileWarningHalf,
  decisionDigest,
} from "../../test/warning-decisions.js";

// Half 2 of 2: the candidates whose SHA-256 starts with an odd byte. With
// the other half's counts these sum to 10,968 decisions, 6,664 reaching,
// 4,304 not, and 8,931 warnings, and their rows together hash to the single
// sweep's digest,
// 8f216fd721ea2167c0eceaa5812b96850f1dc94cf1c03ca8ef1b0dcaa4d6b090.
it("pins the template compile decisions and warning candidates of the odd hash half", async () => {
  const { decisions, warned } = await compileWarningHalf(1);
  expect(decisions).toHaveLength(5_435);
  expect(decisions.filter((row) => row[3])).toHaveLength(3_331);
  expect(decisions.filter((row) => !row[3])).toHaveLength(2_104);
  // Numeric warnings need execution, nonempty rows and repeated non-null values.
  expect(warned).toHaveLength(4_362);
  expect(decisionDigest(decisions)).toBe(
    "7db52da3fdd2e95b1b74b25d53ca272d217f994b1d3bb2df73768ef41a97a62a",
  );
}, 1_800_000);
