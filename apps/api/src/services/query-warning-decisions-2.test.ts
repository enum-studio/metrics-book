import { expect, it } from "vitest";
import {
  decideWarningHalf,
  decisionDigest,
} from "../../test/warning-decisions.js";

// Half 2 of 2: the candidates whose SHA-256 starts with an odd byte. With
// the other half's counts these sum to 11,411 decisions, 7,010 reaching,
// 4,401 not, and 9,121 warnings, and their rows together hash to the single
// sweep's digest,
// fedea50ac5a34ad315dee449a09e47a49ebbafe0c0d7c5e6c1788cd1414b632c.
it("pins the template warning decisions and candidates of the odd hash half", async () => {
  const { decisions, warned } = await decideWarningHalf(1);
  expect(decisions).toHaveLength(5_654);
  expect(decisions.filter((row) => row[3])).toHaveLength(3_507);
  expect(decisions.filter((row) => !row[3])).toHaveLength(2_147);
  // Numeric warnings need execution, nonempty rows and repeated non-null values.
  expect(warned).toHaveLength(4_446);
  expect(decisionDigest(decisions)).toBe(
    "3e9523fe4307ebe2295e3ce68b44ab573722c4d9741c9f2910206a9330d5d01b",
  );
}, 1_800_000);
