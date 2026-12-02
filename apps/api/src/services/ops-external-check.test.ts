import { expect, it } from "vitest";
import { opsCheck } from "../ops/components.js";
import { externalCheck } from "./ops-health.js";

it("warns in the no_evidence style when no external check is configured", () => {
  const row = externalCheck(null);
  expect(opsCheck.parse(row)).toMatchObject({
    code: "external_check",
    field: "monitoring.external_check_url",
    evidence: "no_evidence",
    value: null,
    rule: "A check outside the VM must be recorded in monitoring.external_check_url.",
    passed: true,
  });
  expect(row.suggestion).toContain("monitoring.external_check_url");
  expect(row.suggestion).toContain("stack.yml");
});

it("passes and names the URL when an external check is configured", () => {
  const url = "https://status.example.com/metrics-book";
  expect(opsCheck.parse(externalCheck(url))).toMatchObject({
    code: "external_check",
    field: "monitoring.external_check_url",
    evidence: "measured",
    value: url,
    rule: "External check status page recorded, not verified.",
    passed: true,
  });
});
