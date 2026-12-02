import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("records sign-ins without a file storage mode switch", () => {
  const source = readFileSync(new URL("./auth.ts", import.meta.url), "utf8");
  const record = source.slice(
    source.indexOf("async function recordSignIn("),
    source.indexOf("async function refuseTooManyGroups("),
  );
  expect(record).not.toContain("databaseAccessEnabled");
});

it("uses the shared grant shape for access-change input", () => {
  const source = readFileSync(
    new URL("../services/access-management.ts", import.meta.url),
    "utf8",
  );
  expect(source).toMatch(/const fields = grantShape\.shape/);
});
