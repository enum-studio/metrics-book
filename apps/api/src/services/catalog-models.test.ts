import { describe, expect, it } from "vitest";
import {
  modelFolder,
  modelList,
  type ModelsRow,
  placeModels,
} from "./catalog-models.js";

const stamp = {
  git_sha: "a".repeat(40),
  synced_at: "2026-11-30T10:00:00.000Z",
};
const ran = new Date("2026-11-30T09:00:00.000Z");

function row(
  name: string,
  path: string | null,
  extra: Partial<ModelsRow> = {},
): ModelsRow {
  return {
    id: `dbt_model:${name}`,
    name,
    label: null,
    layer: "staging",
    description: `About ${name}.`,
    template: null,
    path,
    materialization: "view",
    can_describe_all: true,
    last_run_at: ran,
    last_built_at: ran,
    built_in_last_run: true,
    passed: 2,
    failed: 0,
    ...extra,
  };
}

const rows = [
  row("stg_shop_orders", "models/staging/shop/stg_shop_orders.sql"),
  row("stg_shop_items", "models/staging/shop/stg_shop_items.sql", {
    failed: 1,
  }),
  row("stg_ads_spend", "models/staging/ads/stg_ads_spend.sql", {
    description: null,
    built_in_last_run: false,
  }),
  row("int_orders", "models/intermediate/int_orders.sql", {
    layer: "intermediate",
  }),
  row("fct_orders", "./models/marts/fct_orders.sql", {
    layer: "mart",
    passed: null,
    failed: null,
  }),
  row("dim_root", "models/dim_root.sql", { layer: "mart" }),
  // Placed nowhere: its file is not the caller's, or its path is unsafe.
  row("partly_hidden", "models/secret/partly_hidden.sql", {
    can_describe_all: false,
  }),
  row("escaping", "models/%2e%2e/escaping.sql"),
];

// As the service decides it: a file the caller may see, and a safe path.
const fileOf =
  (canReadPaths: boolean) =>
  (model: ModelsRow): string | undefined =>
    canReadPaths &&
    model.can_describe_all &&
    model.path !== null &&
    !model.path.includes("%")
      ? model.path.replace(/^\.\//u, "")
      : undefined;
const place = (canReadPaths = true) =>
  placeModels(rows, {
    fileOf: fileOf(canReadPaths),
    text: (value) => value,
    summary: (value) => value ?? "",
    metrics: new Map([["dbt_model:fct_orders", 3]]),
  });

describe("placeModels", () => {
  it("places only models whose file the caller may see, and counts the rest", () => {
    const placed = place();
    expect(placed.unplaced).toBe(2);
    expect(placed.models.map((model) => model.name)).not.toContain(
      "partly_hidden",
    );
    expect(JSON.stringify(placed.models)).not.toContain("secret");
    expect(placed.lastRunAt).toBe(ran.toISOString());
    const fct = placed.models.find((model) => model.name === "fct_orders");
    expect(fct).toMatchObject({
      folder: "models/marts",
      file: "models/marts/fct_orders.sql",
      tests: null,
      failing: false,
      metric_count: 3,
    });
  });

  it("places nothing for a caller who may not see files", () => {
    const placed = place(false);
    expect(placed.models).toEqual([]);
    expect(placed.unplaced).toBe(rows.length);
  });
});

describe("modelFolder", () => {
  const { models, unplaced, lastRunAt } = place();
  const folder = (path: string, offset = 0, limit = 100) =>
    modelFolder(
      models,
      { path, offset, limit, unplaced, lastRunAt, readmes: new Map() },
      stamp,
    );

  it("aggregates child folders at or below, with health and layer", () => {
    const root = folder("");
    expect(root.model_count).toBe(6);
    expect(root.folders.map((child) => child.path)).toEqual(["models"]);
    expect(root.folder_count).toBe(1);
    expect(root.folders[0]?.folder_count).toBe(3);
    expect(root.models).toEqual([]);
    const top = folder("models");
    expect(top.folder_count).toBe(3);
    expect(top.models.map((model) => model.name)).toEqual(["dim_root"]);
    expect(top.folders).toEqual([
      {
        name: "intermediate",
        path: "models/intermediate",
        model_count: 1,
        folder_count: 0,
        failing_count: 0,
        not_built_count: 0,
        undocumented_count: 0,
        layer: "intermediate",
        package: false,
        description: null,
      },
      {
        name: "marts",
        path: "models/marts",
        model_count: 1,
        folder_count: 0,
        failing_count: 0,
        not_built_count: 0,
        undocumented_count: 0,
        layer: "mart",
        package: false,
        description: null,
      },
      {
        name: "staging",
        path: "models/staging",
        model_count: 3,
        folder_count: 2,
        failing_count: 1,
        not_built_count: 1,
        undocumented_count: 1,
        layer: "staging",
        package: false,
        description: null,
      },
    ]);
    expect(top.project).toEqual({
      model_count: 6,
      folder_count: 6,
      package_count: 0,
      unplaced_count: 2,
      last_run_at: ran.toISOString(),
      failing_count: 1,
      not_built_count: 1,
      undocumented_count: 1,
    });
  });

  it("lists every folder below only when asked, each as its own answer counts it", () => {
    expect(folder("")).not.toHaveProperty("descendants");
    const tree = modelFolder(
      models,
      {
        path: "",
        offset: 0,
        limit: 100,
        readmes: new Map(),
        unplaced,
        lastRunAt,
        descendants: true,
      },
      stamp,
    );
    expect(tree.descendants?.map((each) => each.path)).toEqual([
      "models",
      "models/intermediate",
      "models/marts",
      "models/staging",
      "models/staging/ads",
      "models/staging/shop",
    ]);
    // The same counts as each folder's own parent answer, so the tree and the folder pages agree.
    const byPath = new Map(tree.descendants?.map((each) => [each.path, each]));
    for (const parent of ["", "models", "models/staging"])
      for (const child of folder(parent).folders)
        expect(byPath.get(child.path)).toEqual(child);
    expect(JSON.stringify(tree.descendants)).not.toContain("secret");
    const below = modelFolder(
      models,
      {
        path: "models/staging",
        offset: 0,
        limit: 100,
        readmes: new Map(),
        unplaced,
        lastRunAt,
        descendants: true,
      },
      stamp,
    );
    expect(below.descendants?.map((each) => each.path)).toEqual([
      "models/staging/ads",
      "models/staging/shop",
    ]);
  });

  it("gives each folder its README's first paragraph and the asked folder its whole README", () => {
    const readmes = new Map([
      [
        "models/staging",
        {
          readme: "# staging\n\nOne model per source.",
          summary: "One model per source.",
        },
      ],
      ["models/marts", { readme: "# marts", summary: null }],
      ["models/secret", { readme: "# secret\n\nHidden.", summary: "Hidden." }],
    ]);
    const answer = (path: string, descendants = false) =>
      modelFolder(
        models,
        {
          path,
          offset: 0,
          limit: 100,
          unplaced,
          lastRunAt,
          descendants,
          readmes,
        },
        stamp,
      );
    const top = answer("models");
    expect(top.readme).toBeNull();
    expect(
      Object.fromEntries(
        top.folders.map((each) => [each.name, each.description]),
      ),
    ).toEqual({
      intermediate: null,
      marts: null,
      staging: "One model per source.",
    });
    expect(answer("models/staging").readme).toBe(
      "# staging\n\nOne model per source.",
    );
    expect(answer("").readme).toBeNull();
    const tree = answer("", true);
    expect(
      tree.descendants?.find((each) => each.path === "models/staging")
        ?.description,
    ).toBe("One model per source.");
    // A folder that holds no model the caller sees shows no README.
    expect(answer("models/secret").readme).toBeNull();
    expect(JSON.stringify(tree)).not.toContain("Hidden");
  });

  it("pages a folder's own models by name", () => {
    const first = folder("models/staging/shop", 0, 1);
    expect(first.model_count).toBe(2);
    expect(first.models.map((model) => model.name)).toEqual(["stg_shop_items"]);
    expect(first.next_offset).toBe(1);
    const second = folder("models/staging/shop", 1, 1);
    expect(second.models.map((model) => model.name)).toEqual([
      "stg_shop_orders",
    ]);
    expect(second.next_offset).toBeNull();
    expect(first.models[0]).not.toHaveProperty("text");
  });

  it("answers a missing folder and a prefix of a name as empty", () => {
    for (const path of ["models/nowhere", "models/stag", "models/secret"]) {
      const answer = folder(path);
      expect(answer).toMatchObject({ model_count: 0, folders: [], models: [] });
    }
  });

  it("marks package roots and counts packages", () => {
    const packaged = placeModels(
      [row("util", "dbt_packages/dbt_utils/models/util.sql")],
      {
        fileOf: fileOf(true),
        text: (value) => value,
        summary: (value) => value ?? "",
        metrics: new Map(),
      },
    );
    const answer = modelFolder(
      packaged.models,
      {
        path: "",
        offset: 0,
        limit: 10,
        unplaced: 0,
        lastRunAt: null,
        readmes: new Map(),
      },
      stamp,
    );
    expect(answer.folders[0]).toMatchObject({
      path: "dbt_packages",
      package: true,
    });
    expect(answer.project.package_count).toBe(1);
  });
});

describe("modelList", () => {
  const { models } = place();
  const list = (input: Parameters<typeof modelList>[1]) =>
    modelList(models, input, stamp);

  it("searches name, description and file across the project", () => {
    const names = (q: string) =>
      list({ q, offset: 0, limit: 100 }).models.map((model) => model.name);
    expect(names("SHOP")).toEqual(["stg_shop_items", "stg_shop_orders"]);
    expect(names("about int")).toEqual(["int_orders"]);
    expect(names("models/marts")).toEqual(["fct_orders"]);
    expect(names("partly")).toEqual([]);
  });

  it("filters by health and folder, grouped by folder", () => {
    const only = (filter: "failing" | "not_built" | "undocumented") =>
      list({ only: filter, offset: 0, limit: 100 }).models.map(
        (model) => model.name,
      );
    expect(only("failing")).toEqual(["stg_shop_items"]);
    expect(only("not_built")).toEqual(["stg_ads_spend"]);
    expect(only("undocumented")).toEqual(["stg_ads_spend"]);
    const staging = list({ path: "models/staging", offset: 0, limit: 2 });
    expect(staging.total).toBe(3);
    expect(staging.next_offset).toBe(2);
    expect(staging.models.map((model) => model.folder)).toEqual([
      "models/staging/ads",
      "models/staging/shop",
    ]);
  });
});
