import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createLogger } from "../log.js";
import {
  decisionStoreAge,
  POLICY_READS_FILE,
  policyReadsMore,
} from "./policy-reads.js";

// The api keeps a Cerbos answer across requests only while the image says
// every policy reads nothing but the question (policy-reads.ts). Anything
// else, a file that is not there or does not parse included, keeps nothing.
const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0))
    rmSync(folder, { recursive: true, force: true });
});

function project(content: string | null) {
  const root = mkdtempSync(join(tmpdir(), "policy-reads-"));
  folders.push(root);
  if (content !== null) {
    mkdirSync(join(root, "catalog"));
    writeFileSync(join(root, POLICY_READS_FILE), content);
  }
  const lines: Record<string, unknown>[] = [];
  const logger = createLogger("debug", (line) => {
    lines.push(JSON.parse(line) as Record<string, unknown>);
  });
  return { root, lines, logger };
}

it("keeps the default age when no policy reads more than the question", () => {
  const { root, lines, logger } = project('{"version":1,"reads":[]}');
  expect(decisionStoreAge(root, logger)).toBeUndefined();
  expect(lines).toEqual([]);
});

it("keeps nothing and names each policy that reads more", () => {
  const { root, lines, logger } = project(
    JSON.stringify({
      version: 1,
      reads: [
        {
          file: "access/policies/dataset.yaml",
          reason: "calls now(), which is not on the list of pure functions",
        },
        { file: "access/policies/page.yaml", reason: "reads request.x" },
      ],
    }),
  );
  expect(decisionStoreAge(root, logger)).toBe(0);
  expect(lines.map((line) => line.level)).toEqual(["warn", "warn"]);
  expect(String(lines[0]?.msg)).toContain("access/policies/dataset.yaml");
  expect(String(lines[1]?.msg)).toContain("access/policies/page.yaml");
});

it.each([
  ["no file", null],
  ["not JSON", "not json"],
  ["another version", '{"version":2,"reads":[]}'],
  ["a read with no file", '{"version":1,"reads":[{"reason":"x"}]}'],
  ["an extra key", '{"version":1,"reads":[],"extra":true}'],
])("keeps nothing and says so for %s", (_name, content) => {
  const { root, lines, logger } = project(content);
  expect(decisionStoreAge(root, logger)).toBe(0);
  expect(lines).toHaveLength(1);
  expect(String(lines[0]?.msg)).toContain(POLICY_READS_FILE);
});

it("names the action policies whose answer may be another a moment later", () => {
  const more = (content: string | null, policy: string) =>
    policyReadsMore(project(content).root, ["refund", "restock", undefined])(
      policy,
    );
  const reading = (...files: string[]) =>
    JSON.stringify({
      version: 1,
      reads: files.map((file) => ({ file, reason: "calls now()" })),
    });
  expect(more(reading(), "refund")).toBe(false);
  const refund = reading("access/policies/actions/refund.yaml");
  expect(more(refund, "refund")).toBe(true);
  expect(more(refund, "restock")).toBe(false);
  // What another file holds may be shared by every policy.
  for (const file of [
    "access/policies/common.yaml",
    "access/policies/actions/common.yml",
  ])
    expect(more(reading(file), "refund"), file).toBe(true);
  // A listed file that does not read the clock says what its plan says.
  const written = (expression: string) => {
    const made = project(refund);
    const folder = join(made.root, "access/policies/actions");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "refund.yaml"), `expr: ${expression}\n`);
    return policyReadsMore(made.root, ["refund"])("refund");
  };
  for (const expression of [
    "R.attr.fields.amount <= double(P.attr.limit)",
    "request.principal.attr.markets",
    "R.attr.row.note == 'snow()'",
  ])
    expect(written(expression), expression).toBe(false);
  for (const expression of [
    'now() > timestamp("2020-01-01T00:00:00Z")',
    "timestamp(R.attr.row.paid_at).timeSince() < duration('720h')",
    "now // soon\n  ()",
  ])
    expect(written(expression), expression).toBe(true);
  // Without the list nobody knows.
  expect(more(null, "refund")).toBe(true);
  expect(more("not json", "refund")).toBe(true);
});
