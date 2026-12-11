import { expect, it } from "vitest";
import {
  decideWarningHalf,
  decisionDigest,
} from "../../test/warning-decisions.js";

// Half 2 of 2: the candidates whose SHA-256 starts with an odd byte. With
// the other half's counts these sum to 10,954 decisions, 6,650 reaching,
// 4,304 not, and 8,931 warnings, and their rows together hash to the single
// sweep's digest,
// c5f3387189164deafc461922218e48e8f29d1a8fecdf0b350b8e49e29e8be0b6.
it("pins the template warning decisions and candidates of the odd hash half", async () => {
  const { decisions, warned } = await decideWarningHalf(1);
  expect(decisions).toHaveLength(5_426);
  expect(decisions.filter((row) => row[3])).toHaveLength(3_322);
  expect(decisions.filter((row) => !row[3])).toHaveLength(2_104);
  // Numeric warnings need execution, nonempty rows and repeated non-null values.
  expect(warned).toHaveLength(4_362);
  expect(decisionDigest(decisions)).toBe(
    "72821e4088b69714ec98cc57ddea5a722ab4ac058cc1a904bcbd03c6182b1f32",
  );
}, 1_800_000);
