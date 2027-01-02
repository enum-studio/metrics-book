import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { count, flat, FOLDERED, input } from "./fixture";
import { navObject } from "./nav-object";
import {
  CONTRACT,
  CURRENT,
  ENTRY_KINDS,
  FIELDS,
  PANEL_IDS,
  PLACES,
  TOOL_IDS,
} from "./types";

const root = resolve(import.meta.dirname, "../../../../..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");

type Object_ = {
  required: string[];
  additionalProperties: boolean;
  properties: Record<string, { enum?: string[]; const?: unknown }>;
};
const schema = JSON.parse(read("packages/parts/nav.schema.json")) as Object_ & {
  $defs: Record<string, Object_>;
};
const rules = parse(read("packages/parts/nav.yml")) as {
  part: string;
  contract: string;
  gives: string;
  templates: string[];
  rules: {
    id: string;
    says?: string;
    why?: string;
    checked_by?: string;
    /** The name of the contract's test that proves the rule. */
    test?: string;
  }[];
};

/** What checks a rule today, each with the file that does. */
const CHECKS: Record<string, string> = {
  contract: "apps/web/src/shell/nav-contract/nav-object.test.ts",
  check: "apps/cli/tests/pages/test_shell_script.py",
  preview: "stack/runner/tests/jobs/test_nav_preview.py",
};

describe("the schema, the types and nav.yml", () => {
  it.each(Object.entries(FIELDS))(
    "agree on the fields of %s",
    (name, fields) => {
      const object = name === "object" ? schema : schema.$defs[name];
      expect(object?.additionalProperties).toBe(false);
      expect(Object.keys(object?.properties ?? {}).sort()).toEqual(
        Object.keys(fields).sort(),
      );
      expect([...(object?.required ?? [])].sort()).toEqual(
        Object.entries(fields)
          .filter(([, need]) => need === "required")
          .map(([field]) => field)
          .sort(),
      );
    },
  );

  it("agree on the closed lists and the contract's name", () => {
    const values = (of: string, field: string) =>
      schema.$defs[of]?.properties[field]?.enum;
    expect(values("entry", "kind")).toEqual([...ENTRY_KINDS]);
    expect(values("entry", "current")).toEqual([...CURRENT]);
    expect(values("tool", "id")).toEqual([...TOOL_IDS]);
    expect(values("panel", "id")).toEqual([...PANEL_IDS]);
    expect(schema.properties["place"]?.enum).toEqual([...PLACES]);
    expect(schema.properties["contract"]?.const).toBe(CONTRACT);
    expect(rules.contract).toBe(CONTRACT);
    expect(rules).toMatchObject({
      part: "nav",
      gives: "nav.schema.json",
      templates: ["side", "none"],
    });
  });

  it("accepts what navObject makes, and nothing added to it", () => {
    const validate = new Ajv2020({ allErrors: true }).compile(schema);
    for (const path of [
      "/",
      "/settings",
      "/catalog/terms",
      "/pages/products/stock/late",
    ]) {
      const made = navObject(input({ path, team: "supply" }));
      expect(validate(made), JSON.stringify(validate.errors)).toBe(true);
      expect(validate({ ...made, more: 1 })).toBe(false);
    }
  });

  it("accepts folders, folded and open, and what was opened last", () => {
    const validate = new Ajv2020({ allErrors: true }).compile(schema);
    const made = navObject(
      input({
        shell: FOLDERED,
        team: "supply",
        path: "/pages/orders/late",
        recent: [{ target: "orders/new", label: "New orders" }],
        counts: { "app:purchasing/orders": count(3, "orders to approve") },
      }),
    );
    const folders = made.entries.flatMap((entry) => entry.folders ?? []);
    // Each of a folder's fields is in what the schema read.
    expect(new Set(folders.flatMap((folder) => Object.keys(folder)))).toEqual(
      new Set(Object.keys(FIELDS.folder)),
    );
    expect(made.entries.map(({ id }) => id)).toContain("core:recent");
    expect(validate(made), JSON.stringify(validate.errors)).toBe(true);
  });
});

describe("the example in the parts spec", () => {
  const spec = read("docs/specs/2026-12-23-parts-and-templates.md");
  const section = /^### D2\.[\s\S]*?(?=^### )/mu.exec(spec)?.[0] ?? "";

  it("is an object the schema accepts", () => {
    const text = /```json\n([\s\S]*?)```/u.exec(section)?.[1] ?? "";
    const example: unknown = JSON.parse(text);
    const validate = new Ajv2020({ allErrors: true }).compile(schema);
    expect(validate(example), JSON.stringify(validate.errors)).toBe(true);
  });

  it("is followed by every prefix an id has", () => {
    const said = /\*\*An `id` never clashes\.\*\*[\s\S]*?(?=\n- )/u.exec(
      section,
    );
    const named = [...(said?.[0] ?? "").matchAll(/`([a-z]+):`/gu)].map(
      ([, prefix]) => prefix,
    );
    const recent = [{ target: "orders/new", label: "New orders" }];
    const made = ["", "supply"].flatMap((team) =>
      navObject(input({ team, recent, shell: FOLDERED })).entries.flatMap(
        (entry) => [
          ...flat([entry]).map(({ id }) => id),
          ...(entry.folders ?? []).map(({ id }) => id),
        ],
      ),
    );
    const prefixes = new Set(
      made.filter((id) => id !== "home").map((id) => id.split(":")[0]),
    );
    expect(named.toSorted()).toEqual([...prefixes].toSorted());
  });
});

describe("the rules of nav.yml", () => {
  it("each say what, why and what checks them", () => {
    expect(new Set(rules.rules.map((rule) => rule.id)).size).toBe(
      rules.rules.length,
    );
    for (const rule of rules.rules) {
      expect(rule.id).toMatch(/^nav\.[a-z_]+$/u);
      expect(rule.says, rule.id).toBeTruthy();
      expect(rule.why, rule.id).toBeTruthy();
      expect(rule.checked_by, rule.id).toBeTruthy();
    }
  });

  it("name no check that does not exist", () => {
    for (const { id, checked_by = "" } of rules.rules) {
      if (checked_by === "nobody") continue;
      const file = CHECKS[checked_by];
      expect(file, `${id}: ${checked_by}`).toBeDefined();
      expect(existsSync(resolve(root, file ?? "")), id).toBe(true);
    }
  });

  it("are each a code of what mb shell preview finds, where it checks them", () => {
    const codes = read("apps/cli/src/metrics_book/output/codes.py");
    const previewed = rules.rules.filter(
      (rule) => rule.checked_by === "preview",
    );
    expect(previewed.length).toBeGreaterThan(0);
    for (const { id } of previewed) expect(codes, id).toContain(`"${id}"`);
  });

  it("name a test of the contract that exists", () => {
    const tests = [
      ...read(CHECKS["contract"] ?? "").matchAll(/^ {2}it\("([^"]+)"/gmu),
    ].map(([, name]) => name);
    const held = rules.rules.filter((rule) => rule.checked_by === "contract");
    expect(held.length).toBeGreaterThan(0);
    for (const { id, test } of held)
      expect(tests, `${id}: ${String(test)}`).toContain(test);
    for (const rule of rules.rules)
      if (rule.checked_by !== "contract")
        expect(rule.test, rule.id).toBeUndefined();
  });
});
