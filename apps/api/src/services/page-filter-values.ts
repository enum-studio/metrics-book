import { valueName, type ValueNames } from "@metrics-book/charts";
import type { FilterSearch } from "@metrics-book/charts/page-filters";
import type { DatasetAnswer } from "./catalog-shapes.js";
import { echoed, givenValues } from "./page-filter-refusals.js";
import { pageDatasets } from "./page-datasets.js";
import type { PageAnswer } from "./pages.js";
import type { QueryAnswer, QueryService } from "./query.js";
import { ServiceError } from "./service-error.js";

type Query = Parameters<QueryService["queryDataset"]>[1];

/** The values read to find the one a caller meant, and how many a refusal lists. */
const VALUES_READ = 1000;
const VALUES_SAID = 10;

type Reads = {
  /** A dataset as the reader sees it. */
  dataset: (
    name: string,
  ) => Promise<Pick<DatasetAnswer, "dimensions" | "models" | "truncated">>;
  /** One governed query, as the page's own blocks send it. */
  query: (input: Query) => Promise<QueryAnswer<string | null>>;
  /** Whether a failed read says only that this reader may not ask it so. */
  refused: (error: unknown) => boolean;
};

type Asked = { dataset: string; dimension: string };

/**
 * Refuses a value of a dimension filter that no row the reader may see has.
 * The page would answer it with empty blocks, which reads as no sales in a
 * country whose name was only misspelled.
 *
 * The values are asked for as the reader, on the datasets the page reads. A
 * value a row rule hides and one that does not exist come back the same way
 * and are refused with the same words. Where the reader's own query is refused
 * or masked, nothing is known and nothing is refused: the blocks say why.
 */
export async function refuseMissingValues(
  page: PageAnswer,
  search: FilterSearch,
  reads: Reads,
) {
  for (const given of givenValues(page, search)) {
    const { name, dimension, choices } = given;
    let missing: string[] | undefined;
    let held: Asked | undefined;
    // The first dataset nearly always has them all; another one of the page is
    // asked only for what it lacks.
    for (const dataset of new Set([
      ...(choices === undefined ? [] : [choices.dataset]),
      ...pageDatasets(page.sections),
    ])) {
      const lacking = await missingIn(
        { dataset, dimension },
        missing ?? given.values,
        reads,
      );
      if (lacking === undefined) continue;
      held ??= { dataset, dimension };
      missing = lacking;
      if (missing.length === 0) break;
    }
    if (held === undefined || missing === undefined || missing.length === 0)
      continue;
    throw await noSuchValue(name, missing, held, page.value_names, reads);
  }
}

const has = (
  { dimensions, models, truncated }: Awaited<ReturnType<Reads["dataset"]>>,
  dimension: string,
) =>
  // A cut list says nothing of what it left out: the query then decides.
  truncated ||
  dimensions.some(({ name }) => name === dimension) ||
  models.some((model) =>
    model.fields.some((field) => `${model.name}.${field.name}` === dimension),
  );

/** Those of `values` no row of the dataset has, or undefined where it cannot be told. */
async function missingIn(
  { dataset, dimension }: Asked,
  values: readonly string[],
  reads: Reads,
): Promise<string[] | undefined> {
  const found = await valuesOf({ dataset, dimension }, reads, values);
  if (found === undefined) return undefined;
  if (found.values.size === 0) return [...values];
  // A number or a day may be written in several ways, so only text is compared.
  return found.text ? values.filter((each) => !found.values.has(each)) : [];
}

/** The values the reader sees, only those of `among` where given. */
async function valuesOf(
  { dataset, dimension }: Asked,
  reads: Reads,
  among?: readonly string[],
) {
  try {
    if (!has(await reads.dataset(dataset), dimension)) return undefined;
    const answer = await reads.query({
      dataset,
      aql: `explore { dimensions { value: ${dimension} } sorts { value asc } }`,
      ...(among !== undefined && {
        input: {
          filters: [{ field: dimension, operator: "is", values: [...among] }],
          conditions: [],
          sorts: [],
          dateDrills: [],
        },
      }),
      limit: VALUES_READ,
      page_size: VALUES_READ,
    });
    if ((answer.masked_fields ?? []).length > 0) return undefined;
    const cells = answer.result.records.map(([cell]) => cell);
    const column = answer.columns.find(({ name }) => name === "value");
    return {
      values: new Set(
        cells.flatMap((cell) =>
          typeof cell === "string" || typeof cell === "boolean"
            ? [String(cell)]
            : [],
        ),
      ),
      text: column?.semantic_type === "text",
    };
  } catch (error) {
    if (reads.refused(error)) return undefined;
    throw error;
  }
}

async function noSuchValue(
  name: string,
  missing: readonly string[],
  held: Asked,
  names: ValueNames | undefined,
  reads: Reads,
) {
  const known = [...((await valuesOf(held, reads))?.values ?? [])];
  const plain = (text: string) => text.trim().toLowerCase();
  // By the name the page shows for it, or in another case.
  const meant = missing.flatMap(
    (each) =>
      known.find(
        (value) =>
          plain(value) === plain(each) ||
          plain(valueName(value, held.dimension, names)) === plain(each),
      ) ?? [],
  );
  const said = known.slice(0, VALUES_SAID).map(echoed);
  const list = `explore { dimensions { ${held.dimension} } }`;
  return new ServiceError(
    400,
    "pages.filter_value_unknown",
    `The filter ${name} has no value ${JSON.stringify(echoed(missing))} that you may see.`,
    undefined,
    {
      field: `filters.${name}`,
      value: echoed(missing),
      rule: "A filter takes the values stored in the data, written exactly as they are, not the names shown for them.",
      suggestion:
        meant.length > 0
          ? `Pass filters: ${JSON.stringify({ [name]: meant.map(echoed) })}.`
          : `${
              said.length === 0
                ? ""
                : `Pass filters: ${JSON.stringify({ [name]: said.slice(0, 1) })}, or another of: ${said.join(", ")}${known.length > said.length ? " and more" : ""}. `
            }For all values, query ${list} on ${held.dataset}.`,
    },
  );
}
