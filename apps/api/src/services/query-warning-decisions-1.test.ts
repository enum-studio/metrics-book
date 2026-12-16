import { expect, it } from "vitest";
import {
  decideWarningHalf,
  decisionDigest,
} from "../../test/warning-decisions.js";

// Half 1 of 2: the candidates whose SHA-256 starts with an even byte. With
// the other half's counts these sum to 11,255 decisions, 6,872 reaching,
// 4,383 not, and 9,085 warnings, and their rows together hash to the single
// sweep's digest,
// 1a962b0cfaf809f1b1fb78973091f9417b769da2a276306065641828a7ff8042.
it("pins the template warning decisions and candidates of the even hash half", async () => {
  const { decisions, warned } = await decideWarningHalf(0);
  expect(decisions).toHaveLength(5_682);
  expect(decisions.filter((row) => row[3])).toHaveLength(3_439);
  expect(decisions.filter((row) => !row[3])).toHaveLength(2_243);
  // Numeric warnings need execution, nonempty rows and repeated non-null values.
  expect(warned).toHaveLength(4_653);
  expect(decisionDigest(decisions)).toBe(
    "94bad8d06ce301b34c8002e0eb01440e2e2ef894085032c9a40389d631fe40fa",
  );
}, 1_800_000);
