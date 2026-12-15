import { queryOptions } from "@tanstack/react-query";
import { api, read } from "../../api/client";
import type { operations } from "../../api/schema";

export type PolicyTags =
  operations["list_policy_tags"]["responses"][200]["content"]["application/json"];
export type PolicyTag =
  operations["get_policy_tag"]["responses"][200]["content"]["application/json"];
export type PolicyTagPeople =
  operations["list_policy_tag_people"]["responses"][200]["content"]["application/json"];
export type TagSummary = PolicyTags["policy_tags"][number];
export type Carrier = PolicyTag["carriers"][number];
export type Problem = PolicyTags["problems"][number];

export const policyTagsQuery = queryOptions({
  queryKey: ["catalog", "policy-tags"],
  queryFn: () => read(api.GET("/api/v1/catalog/policy-tags")),
});

export const policyTagQuery = (name: string) =>
  queryOptions({
    queryKey: ["catalog", "policy-tag", name],
    queryFn: () =>
      read(
        api.GET("/api/v1/catalog/policy-tags/{name}", {
          params: { path: { name } },
        }),
      ),
  });

/** Who sees the real values by name: an admin's read, refused to anyone else. */
export const policyTagPeopleQuery = (tag: string) =>
  queryOptions({
    queryKey: ["admin", "policy-tag-people", tag],
    queryFn: () =>
      read(
        api.GET("/api/v1/admin/policy-tags/{tag}/people", {
          params: { path: { tag } },
        }),
      ),
  });

const plural = (count: number, one: string) =>
  `${count.toLocaleString("en")} ${count === 1 ? one : `${one}s`}`;

/** "12 columns, 4 fields, 2 metrics", leaving out what there is none of. */
export function carriedBy(counts: TagSummary["counts"]): string {
  const parts = [
    counts.columns > 0 && plural(counts.columns, "column"),
    counts.fields > 0 && plural(counts.fields, "field"),
    counts.metrics > 0 && plural(counts.metrics, "metric"),
  ].filter((part) => part !== false);
  return parts.length === 0 ? "None" : parts.join(", ");
}

export const problemCount = (count: number) => plural(count, "problem");

const LAYERS = [
  ["mart", "Marts"],
  ["intermediate", "Intermediate"],
  ["staging", "Staging"],
  ["raw", "Raw tables"],
] as const;

export type Holder<Item extends Carrier = Carrier> = {
  parent: Carrier["parent"];
  items: Item[];
};

/** The carriers under the table, model or dataset that holds each. */
function held<Item extends Carrier>(items: readonly Item[]): Holder<Item>[] {
  return [...Map.groupBy(items, (item) => item.parent.id).values()].flatMap(
    (group) => {
      const [first] = group;
      return first === undefined
        ? []
        : [{ parent: first.parent, items: group }];
    },
  );
}

/** The tagged columns by layer, what people query first and raw data last. */
export function columnsByLayer(carriers: readonly Carrier[]) {
  const columns = carriers.filter(
    ({ kind }) => kind === "dbt_column" || kind === "raw_column",
  );
  const named = new Map<string, string>(LAYERS);
  const order = [...named.keys()];
  return [...Map.groupBy(columns, ({ parent }) => parent.layer)]
    .sort(
      ([a], [b]) =>
        (order.indexOf(a) + 1 || order.length + 1) -
        (order.indexOf(b) + 1 || order.length + 1),
    )
    .map(([layer, items]) => ({
      layer,
      label: named.get(layer) ?? "Other tables",
      tables: held(items),
    }));
}

/** What each dataset offers that carries the tag: its metrics, and its fields by model. */
export function fieldsByDataset(carriers: readonly Carrier[]) {
  const offered = carriers.filter(
    ({ kind }) =>
      kind === "dimension" || kind === "measure" || kind === "metric",
  );
  const names = new Set<string>();
  for (const { kind, parent, datasets } of offered)
    for (const name of kind === "metric" ? [parent.name] : datasets)
      names.add(name);
  return [...names].sort().map((name) => {
    const metrics = offered.filter(
      ({ kind, parent }) => kind === "metric" && parent.name === name,
    );
    return {
      name,
      label: metrics[0]?.parent.label ?? null,
      metrics,
      models: held(
        offered.filter(
          ({ kind, datasets }) => kind !== "metric" && datasets.includes(name),
        ),
      ),
    };
  });
}

export const PROBLEMS: Record<
  Problem["code"],
  { label: string; meaning: string }
> = {
  "policy_tags.lineage_untagged": {
    label: "Locked for everyone",
    meaning:
      "The column is built from one that carries the tag and does not say so itself, so nobody can read it until it does.",
  },
  policy_tags_fallback: {
    label: "Tagged to be safe",
    meaning:
      "What the field reads could not be worked out, so it carries every tag of its model.",
  },
  policy_tags_unfit: {
    label: "Mask does not fit",
    meaning:
      "The tag's mask cannot be used on this type of value, so the value is refused to anyone who may not see it.",
  },
};
