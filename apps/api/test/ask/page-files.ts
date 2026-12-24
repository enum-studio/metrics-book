// Every kind of new block Ask AI can build of a project's metrics and the
// fields they declare, as the api builds it and as the YAML a person copies
// (docs/specs/2026-12-23-ask-in-search.md, decision 6). It asks no model.
// apps/cli/tests/page_catalog/test_ask_blocks.py holds the two sides together.
//
//   pnpm exec tsx test/ask/page-files.ts FOLDER

import { resolve as path } from "node:path";
import { blockOf, type Selection } from "../../src/ask/build.js";
import { metricKey } from "../../src/ask/list.js";
import { pageBlock } from "../../src/ask/page-block.js";
import { valuesOf } from "../../src/ask/values.js";
import { readProject } from "./project.js";

const [folder] = process.argv.slice(2);
if (folder === undefined) throw new Error("Name the project's folder.");
const { metrics, project } = await readProject(path(folder));
const held = new Map(metrics.map((each) => [metricKey(each), each]));

const selections = metrics.flatMap((metric): Selection[] => {
  const base = {
    metrics: [metricKey(metric)],
    rows: null,
    columns: null,
    values: [],
  };
  const [first, second] = metric.splits;
  return [
    { ...base, kind: "kpi_tiles" },
    { ...base, kind: "trend" },
    ...(first && second
      ? [
          {
            ...base,
            kind: "pivot" as const,
            rows: first.field,
            columns: second.field,
          },
        ]
      : []),
    ...metric.splits.flatMap(({ field, label }): Selection[] => {
      const known = project.values(field);
      const value = known && valuesOf(known)[0]?.value;
      return [
        { ...base, kind: "table", rows: field },
        { ...base, kind: "trend", rows: field },
        ...(value === undefined
          ? []
          : [
              {
                ...base,
                kind: "kpi_tiles" as const,
                values: [{ field, label, values: [value] }],
              },
            ]),
      ];
    }),
  ];
});

process.stdout.write(
  JSON.stringify(
    selections.flatMap((selection) => {
      const built = blockOf(selection, held, project);
      if (built === null)
        throw new Error(`No block holds ${JSON.stringify(selection)}`);
      const yaml = pageBlock(built.block, built.selection, held);
      return yaml === null ? [] : [{ block: built.block, yaml }];
    }),
  ),
);
