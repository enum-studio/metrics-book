import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { ASKERS, ASKS, DENIED, auditLine, decide, signsIn } from "./gate";

const REPO = new URL("../../../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, REPO), "utf8");
const [maya, sam, preview] = ASKERS;
const [sales, profit] = ASKS;

describe("the access check", () => {
  it("lets viewer read an open domain and keeps it out of a restricted one", () => {
    expect(decide(sam, sales).allowed).toBe(true);
    expect(decide(sam, profit)).toEqual({
      allowed: false,
      rule: "The profit domain is restricted, which keeps viewer out.",
      answer: DENIED,
    });
    expect(decide(preview, profit).allowed).toBe(false);
  });

  it("lets a domain's own viewer read it, restricted or not", () => {
    expect(decide(maya, profit).rule).toBe(
      "profit_viewer reads the profit domain, restricted or not.",
    );
  });

  it("writes the audit line and the sign-in line", () => {
    expect(auditLine(1, sam, profit)).toBe(
      "audit_event 1 · person sam · mcp · ecommerce_profit · deny",
    );
    expect(auditLine(2, preview, sales)).toBe(
      "audit_event 2 · service_account report_preview · api · ecommerce_sales · allow",
    );
    expect(signsIn(sam)).toBe("Sam, marketing, through Codex, with viewer.");
  });

  it("follows the code: the refusal, the policy, the sample's names", () => {
    expect(read("apps/api/src/services/codes.ts")).toContain(DENIED);
    const policy = read(
      "examples/ecommerce/access/policies/dataset_readers.yaml",
    );
    expect(policy).toContain('R.attr.domain + "_viewer" in P.roles');
    expect(policy).toContain("R.attr.restricted == false");
    const schema = read("apps/api/src/db/schema.ts");
    for (const kind of new Set(ASKERS.map((a) => a.kind)))
      expect(schema).toContain(`'${kind}'`);
    expect(read("examples/ecommerce/access/service_accounts.yml")).toMatch(
      /- name: report_preview\n(?:.*\n)*?\s+roles: \[viewer\]/,
    );
    for (const ask of ASKS) {
      const dataset = read(
        `templates/ecommerce/semantic/datasets/${ask.dataset}.dataset.aml`,
      );
      expect(dataset).toContain(`@tag('domain:${ask.domain}')`);
      expect(dataset).toContain(`metric ${ask.metric} {`);
    }
  });
});
