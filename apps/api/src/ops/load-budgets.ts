import { lstatSync, readFileSync, realpathSync, type Stats } from "node:fs";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { parseDocument } from "yaml";
import schema from "./budgets.schema.json" with { type: "json" };

export type Budget = {
  name: string;
  measure:
    | "transform_wall_ms"
    | "query_p95_ms"
    | "step_peak_rss_bytes"
    | "embedding_month_micro_usd";
  maximum: number;
  selector: string | null;
};
export type Budgets = { entries: readonly Budget[] };
type Source = {
  format: 1;
  budgets: (Omit<Budget, "selector"> & { selector?: string })[];
};
const FILE = "perf/budgets.yml";
const ajv = new Ajv2020();
ajv.addVocabulary(["patternErrorMessage", "errorMessage", "suggestion"]);
const validate = ajv.compile<Source>(schema);

/** Read only from the reviewed project image, once at startup. */
export function loadOpsBudgets(projectRoot: string): Budgets {
  const path = join(projectRoot, FILE);
  let found: Stats | undefined;
  try {
    found = lstatSync(path, { throwIfNoEntry: false });
  } catch (cause) {
    throw new Error(`${FILE}: cannot read file`, { cause });
  }
  if (found === undefined) return { entries: [] };
  if (!found.isFile()) throw new Error(`${FILE}: must be a regular file`);
  if (realpathSync(path) !== join(realpathSync(projectRoot), FILE))
    throw new Error(`${FILE}: must remain inside the project`);
  if (found.size > 256 * 1024)
    throw new Error(`${FILE}: must be at most 262144 bytes`);
  let document: unknown;
  try {
    const parsed = parseDocument(readFileSync(path, "utf8"), {
      prettyErrors: false,
      schema: "core",
      merge: false,
      resolveKnownTags: false,
      uniqueKeys: true,
      stringKeys: true,
      strict: true,
    });
    if (parsed.errors.length || parsed.warnings.length)
      throw new Error("invalid YAML");
    document = parsed.toJS({ maxAliasCount: 100 });
  } catch (cause) {
    throw new Error(`${FILE}: invalid YAML or alias limit exceeded`, { cause });
  }
  if (!validate(document)) {
    const problem = validate.errors?.[0];
    throw new Error(
      `${FILE}: ${problem?.instancePath ?? ""}: ${problem?.message ?? "invalid budgets"}`,
    );
  }
  const names = new Set<string>();
  const entries = document.budgets.map((entry, index) => {
    if (names.has(entry.name))
      throw new Error(
        `${FILE}: budgets[${String(index)}].name: duplicate name`,
      );
    names.add(entry.name);
    return Object.freeze({ ...entry, selector: entry.selector ?? null });
  });
  return Object.freeze({ entries: Object.freeze(entries) });
}
