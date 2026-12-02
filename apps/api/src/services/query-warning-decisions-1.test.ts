import { expect, it } from "vitest";
import {
  compileWarningHalf,
  decisionDigest,
} from "../../test/warning-decisions.js";

// Half 1 of 2: the candidates whose SHA-256 starts with an even byte. With
// the other half's counts these sum to 10,968 decisions, 6,664 reaching,
// 4,304 not, and 8,931 warnings, and their rows together hash to the single
// sweep's digest,
// 8f216fd721ea2167c0eceaa5812b96850f1dc94cf1c03ca8ef1b0dcaa4d6b090.
it("pins the template compile decisions and warning candidates of the even hash half", async () => {
  const { decisions, warned } = await compileWarningHalf(0);
  expect(decisions).toHaveLength(5_533);
  expect(decisions.filter((row) => row[3])).toHaveLength(3_333);
  expect(decisions.filter((row) => !row[3])).toHaveLength(2_200);
  // Numeric warnings need execution, nonempty rows and repeated non-null values.
  expect(warned).toHaveLength(4_569);
  expect(decisionDigest(decisions)).toBe(
    "cd669f4fc61e3493c90a5ed4c0875309043c0c0cec74d1580f30fff8ff3e9aab",
  );
}, 1_800_000);
