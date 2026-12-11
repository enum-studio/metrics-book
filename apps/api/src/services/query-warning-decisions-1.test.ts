import { expect, it } from "vitest";
import {
  decideWarningHalf,
  decisionDigest,
} from "../../test/warning-decisions.js";

// Half 1 of 2: the candidates whose SHA-256 starts with an even byte. With
// the other half's counts these sum to 10,954 decisions, 6,650 reaching,
// 4,304 not, and 8,931 warnings, and their rows together hash to the single
// sweep's digest,
// c5f3387189164deafc461922218e48e8f29d1a8fecdf0b350b8e49e29e8be0b6.
it("pins the template warning decisions and candidates of the even hash half", async () => {
  const { decisions, warned } = await decideWarningHalf(0);
  expect(decisions).toHaveLength(5_528);
  expect(decisions.filter((row) => row[3])).toHaveLength(3_328);
  expect(decisions.filter((row) => !row[3])).toHaveLength(2_200);
  // Numeric warnings need execution, nonempty rows and repeated non-null values.
  expect(warned).toHaveLength(4_569);
  expect(decisionDigest(decisions)).toBe(
    "9891d361e5cacc0f7f5fb288b06d51c94f9256c06b60f9d0b229567832ec0ac3",
  );
}, 1_800_000);
