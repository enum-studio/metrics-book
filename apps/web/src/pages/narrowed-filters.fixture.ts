import { act } from "react";
import { pageQuery, shellQuery } from "./data";
import { openAt, PAGE, SHELL } from "./test-open";

/** Invented venue classes: a subcategory belongs to one category. */
export const ROWS = [
  ["Yoga", "Mats"],
  ["Yoga", "Pilates"],
  ["Pools", "Swimming"],
] as const;

const DATASET = {
  dimensions: [],
  models: [
    {
      name: "classes",
      fields: [{ name: "category" }, { name: "subcategory" }],
    },
  ],
  relationships: [],
};

type Body = {
  aql: string;
  input?: { filters: { field: string; values: string[] }[] };
};

/** What was asked for, in order: a dataset read or a list query. */
export const asked = {
  lists: [] as { field: string; by: string[] }[],
  datasets: 0,
};

/**
 * Answers the list queries from ROWS. A filter on the `refuse` field is refused
 * with `code`, `fails` breaks every narrowed read, `many` fills a narrowed
 * list to its limit, `decimals` makes every list a decimal column, and a
 * narrowed read waits for `held`.
 */
export const server = {
  refuse: "",
  code: "masked_field_filter",
  fails: false,
  many: false,
  decimals: false,
  held: undefined as Promise<undefined> | undefined,
};

export function forgetAsked() {
  asked.lists.length = 0;
  asked.datasets = 0;
  Object.assign(server, {
    refuse: "",
    code: "masked_field_filter",
    fails: false,
    many: false,
    decimals: false,
    held: undefined,
  });
}

export async function answer(request: Request): Promise<Response> {
  const path = new URL(request.url).pathname;
  if (path === "/api/v1/datasets/shop") {
    asked.datasets++;
    return Response.json(DATASET);
  }
  if (path !== "/api/v1/query")
    return Response.json(
      { code: "not_found", message: "Not here." },
      { status: 404 },
    );
  const { aql, input } = (await request.json()) as Body;
  const column = (name: string) => (name.endsWith(".category") ? 0 : 1);
  const [, alias = "value", field = ""] =
    /(value|entity_key): ([\w.]+)/.exec(aql) ?? [];
  const filters = input?.filters ?? [];
  asked.lists.push({
    field,
    by: filters.map((each) => `${each.field}=${each.values.join("|")}`),
  });
  if (filters.some((each) => each.field === server.refuse))
    return Response.json(
      { code: server.code, message: "You cannot filter on that field." },
      { status: 403 },
    );
  if (server.fails && filters.length > 0)
    return Response.json(
      { code: "warehouse.unavailable", message: "The warehouse is away." },
      { status: 503 },
    );
  if (filters.length > 0) await server.held;
  if (server.decimals)
    return Response.json({
      columns: [{ name: alias, semantic_type: "number" }],
      result: { fields: [alias], records: [["4.50"], ["5.00"]] },
    });
  const kept = ROWS.filter((row) =>
    filters.every((each) => each.values.includes(row[column(each.field)])),
  );
  const values = [...new Set(kept.map((row) => row[column(field)]))].sort();
  return Response.json({
    columns: [],
    result: {
      fields: [alias],
      records:
        server.many && filters.length > 0
          ? Array.from({ length: 1000 }, (_, at) => [`Value ${String(at)}`])
          : values.map((value) => [value]),
    },
  });
}

/** Lets the reads and the look after the page's own read run. */
export const settle = async () => {
  for (let turn = 0; turn < 8; turn++)
    await act(async () => {
      await new Promise((done) => {
        setTimeout(done);
      });
    });
};

const FILTERS = ["period", "compare", "category", "subcategory", "level"];

export async function openClasses(
  search: string,
  {
    needed,
    under,
  }: {
    /** The page reads nothing without a subcategory, or without one of them. */
    needed?: "several" | "one";
    /** The filter the subcategory is under. */
    under?: "category";
  } = {},
) {
  const subcategory = {
    name: "subcategory",
    kind: "dimension" as const,
    dimension: "classes.subcategory",
    ...(under !== undefined && { under }),
  };
  const opened = await openAt(`/pages/sales/overview${search}`, (client) => {
    client.setQueryData(shellQuery.queryKey, {
      ...SHELL,
      filters: [
        ...SHELL.filters,
        {
          name: "category",
          kind: "dimension",
          dimension: "classes.category",
        },
        subcategory,
        // Opens on a default, on another model: it narrows nothing here.
        {
          name: "level",
          kind: "dimension",
          dimension: "rooms.level",
          default: "Open",
        },
      ],
    });
    // The test client holds every query: let a needed filter's list be read.
    client.setQueryDefaults(["pages", "entities"], { enabled: true });
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      filters: FILTERS,
      ...(needed !== undefined && {
        filter_definitions: [
          ...SHELL.filters,
          {
            name: "category",
            kind: "dimension" as const,
            dimension: "classes.category",
          },
          { ...subcategory, needed, choices: { dataset: "shop" } },
        ],
      }),
    });
  });
  await settle();
  return opened;
}

export const chip = (name: string) => {
  const found = document.querySelector<HTMLElement>(
    `fieldset [data-filter='${name}']`,
  );
  if (found === null) throw new Error(`no chip ${name}`);
  return found;
};
export const popover = () => document.querySelector<HTMLElement>(".pop");
export const rows = () =>
  [...(popover()?.querySelectorAll(".opt-row") ?? [])].map(
    (each) => each.textContent,
  );
export const press = async (element: Element | null | undefined) => {
  if (!(element instanceof HTMLElement)) throw new Error("nothing to press");
  act(() => {
    element.click();
  });
  await settle();
};
export const open = (name: string) =>
  press(chip(name).querySelector(".dim-open"));
export const option = (text: string) =>
  [...(popover()?.querySelectorAll(".opt-row") ?? [])]
    .find((each) => each.textContent === text)
    ?.querySelector("input");
export const button = (root: ParentNode | null | undefined, text: string) =>
  [...(root?.querySelectorAll("button") ?? [])].find(
    (each) => each.textContent === text,
  );
