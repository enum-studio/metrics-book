// A project as the Ask AI harness reads it: the built page catalog and the
// semantic nodes, for one reader who may see everything and no row rules.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as path } from "node:path";
import { loadPageCatalog } from "../../src/access/page-catalog.js";
import { listBlocks } from "../../src/ask/blocks.js";
import type { Project } from "../../src/ask/build.js";
import { catalogEntries, type CatalogRow } from "../../src/ask/catalog.js";
import type { FieldValues } from "../../src/ask/values.js";
import { blockRefs, readerBlocks } from "../../src/services/search-blocks.js";

const ROOT = path(import.meta.dirname, "../../../..");

export async function readProject(folder: string) {
  const dumped = JSON.parse(
    execFileSync(
      "uv",
      ["run", "python", path(import.meta.dirname, "dump.py"), path(folder)],
      { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    ),
  ) as {
    catalog: unknown;
    nodes: CatalogRow[];
    listed: Record<string, string[]>;
  };
  const scratch = mkdtempSync(join(tmpdir(), "ask-project-"));
  mkdirSync(join(scratch, "catalog"));
  writeFileSync(
    join(scratch, "catalog/pages.json"),
    JSON.stringify(dumped.catalog),
  );
  const pages = loadPageCatalog(scratch);
  rmSync(scratch, { recursive: true, force: true });

  const queryable = new Set(
    dumped.nodes.flatMap((node) => (node.dataset ? [node.dataset] : [])),
  );
  const { metrics, fields } = catalogEntries(dumped.nodes, queryable);
  // No page of the sample shop limits a figure, so finding's read asks neither
  // the database nor Cerbos; a page that did would fail loudly on these.
  const none = undefined as never;
  const { blocks: seen } = await readerBlocks(
    { pool: none, authorizer: none, catalog: none },
    none,
    { visible: pages.pages, datasets: queryable, queryable, labels: undefined },
  );
  const shown = new Map(
    seen.map(({ page, place, block }) => [
      `${page.path} ${place}`,
      [...blockRefs(block).fields],
    ]),
  );
  const blocks = listBlocks(seen, pages, fields);
  const named = new Map(
    (pages.value_names ?? []).map((each) => [each.field, each]),
  );
  const values = (field: string): FieldValues | undefined => {
    const own = named.get(field);
    const listed =
      dumped.listed[field] ??
      dumped.listed[field.slice(field.indexOf(".") + 1)];
    return own === undefined && listed === undefined
      ? undefined
      : { names: own?.names, alsoCalled: own?.also_called, listed };
  };
  const project: Project = {
    values,
    filterable: new Set(
      pages.shell.filters.flatMap((each) =>
        each.dimension ? [each.dimension] : [],
      ),
    ),
  };
  return { pages, metrics, blocks, shown, project };
}
