import { expect, it } from "vitest";
import {
  decideWarningHalf,
  decisionDigest,
} from "../../test/warning-decisions.js";

// Half 1 of 2: the candidates whose SHA-256 starts with an even byte. With
// the other half's counts these sum to 11,411 decisions, 7,010 reaching,
// 4,401 not, and 9,121 warnings, and their rows together hash to the single
// sweep's digest,
// fedea50ac5a34ad315dee449a09e47a49ebbafe0c0d7c5e6c1788cd1414b632c.
it("pins the template warning decisions and candidates of the even hash half", async () => {
  const { decisions, warned } = await decideWarningHalf(0);
  expect(decisions).toHaveLength(5_757);
  expect(decisions.filter((row) => row[3])).toHaveLength(3_503);
  expect(decisions.filter((row) => !row[3])).toHaveLength(2_254);
  // Numeric warnings need execution, nonempty rows and repeated non-null values.
  expect(warned).toHaveLength(4_675);
  expect(decisionDigest(decisions)).toBe(
    "16be39268fe6fc901e389b1d9164f9022868de3e755af99ae33376e5e3b907d1",
  );
}, 1_800_000);
