import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The glossary's facts that a build cannot check: a term's metric is one the
// sample shop still defines, and its sum adds up where every row is money.
const terms = new URL("../content/glossary/", import.meta.url);
const datasets = new URL(
  "../../../../templates/ecommerce/semantic/datasets/",
  import.meta.url,
);
const files = readdirSync(terms).filter((name) => name.endsWith(".mdx"));
const read = (name: string) => readFileSync(new URL(name, terms), "utf8");

const amount = (text: string): number | null => {
  const found = /^(-?)€([\d,]+(?:\.\d+)?)$/.exec(text.trim());
  if (!found) return null;
  const [, minus, digits] = found;
  return Number(digits.replaceAll(",", "")) * (minus ? -1 : 1);
};

describe("the glossary", () => {
  it("names only metrics the sample shop defines", () => {
    const named = files.flatMap((file) => {
      const metric = /^metric: (\w+)\.(\w+)$/m.exec(read(file));
      return metric ? [{ file, dataset: metric[1], metric: metric[2] }] : [];
    });
    expect(named.length).toBeGreaterThan(10);
    for (const { file, dataset, metric } of named) {
      const source = readFileSync(
        new URL(`${dataset}.dataset.aml`, datasets),
        "utf8",
      );
      expect(source, file).toContain(`\n  metric ${metric} {`);
    }
  });

  it("adds up from what comes in to what is left", () => {
    let sums = 0;
    for (const file of files) {
      const rows = [...read(file).matchAll(/^ {4}- (\[.*\])$/gm)].map(
        ([, row]) => (JSON.parse(row) as [string, string])[1],
      );
      const amounts = rows.map(amount);
      // A sum takes something off: rows of other kinds are steps or shares.
      if (!rows.some((row) => row.startsWith("-"))) continue;
      const money = amounts.filter((value) => value !== null);
      const total = amounts.at(-1) ?? money.pop();
      const parts = amounts.at(-1) === null ? money : money.slice(0, -1);
      expect(total, file).toBeDefined();
      const sum = parts.reduce((left, value) => left + value, 0);
      expect(Math.abs(sum - (total ?? 0)), file).toBeLessThanOrEqual(1);
      sums += 1;
    }
    expect(sums).toBeGreaterThan(2);
  });
});
