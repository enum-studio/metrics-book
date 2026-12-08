import type { QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, expect, it } from "vitest";
import { ApiError } from "../../api/client";
import { close, openAt } from "../../pages/test-open";
import {
  type ChildFolder,
  type FolderAnswer,
  type FolderModel,
  folderIndexQuery,
  folderModelsQuery,
  modelSearchQuery,
} from "./folders";

afterEach(() => {
  close();
  localStorage.removeItem("mb-model-folders-open");
});

const catalog = {
  synced_at: "2026-11-24T10:00:00Z",
} as FolderAnswer["catalog"];
const health = { failing_count: 0, not_built_count: 0, undocumented_count: 0 };

function child(path: string, fields: Partial<ChildFolder> = {}): ChildFolder {
  return {
    name: path.split("/").at(-1) ?? path,
    path,
    model_count: 2,
    folder_count: 0,
    layer: null,
    package: false,
    description: null,
    ...health,
    ...fields,
  };
}

function model(
  name: string,
  folder: string,
  fields: Partial<FolderModel> = {},
) {
  return {
    id: `dbt_model:${name}`,
    name,
    label: null,
    description: "Orders as the shop records them.",
    layer: "staging",
    materialization: "view",
    from_template: false,
    folder,
    file: `${folder}/${name}.sql`,
    last_built_at: "2026-11-24T11:00:00Z",
    built_in_last_run: true,
    tests: { passed: 3, failed: 0 },
    failing: false,
    not_built: false,
    undocumented: false,
    metric_count: 2,
    ...fields,
  } satisfies FolderModel;
}

const project = {
  model_count: 6,
  folder_count: 5,
  package_count: 0,
  unplaced_count: 0,
  last_run_at: "2026-11-24T11:00:00Z",
  failing_count: 1,
  not_built_count: 1,
  undocumented_count: 1,
};

function answer(
  path: string,
  folders: ChildFolder[],
  models: FolderModel[] = [],
  fields: Partial<FolderAnswer> = {},
): FolderAnswer {
  return {
    path,
    readme: null,
    model_count: 6,
    folder_count: folders.length,
    ...health,
    folders,
    models,
    next_offset: null,
    project,
    catalog,
    ...fields,
  };
}

const ROOT = answer("", [child("models", { model_count: 6, folder_count: 3 })]);
const MODELS = answer("models", [
  child("models/staging", {
    layer: "staging",
    folder_count: 1,
    failing_count: 1,
    not_built_count: 1,
  }),
  child("models/marts", { layer: "mart", undocumented_count: 1 }),
  child("models/utilities", { model_count: 1 }),
]);
const STAGING = answer(
  "models/staging",
  [child("models/staging/shop", { failing_count: 1 })],
  [
    model("stg_orders", "models/staging"),
    model("stg_refunds", "models/staging", {
      description: null,
      undocumented: true,
      built_in_last_run: false,
      not_built: true,
      tests: { passed: 1, failed: 1 },
      failing: true,
    }),
  ],
  {
    model_count: 4,
    failing_count: 1,
    not_built_count: 1,
    undocumented_count: 1,
  },
);

/** Every folder in one answer, as `descendants=true` sends it. */
const INDEX = answer("", ROOT.folders, [], {
  descendants: [
    child("models", { model_count: 6, folder_count: 3 }),
    child("models/staging", {
      layer: "staging",
      model_count: 4,
      folder_count: 1,
      failing_count: 1,
      not_built_count: 1,
      undocumented_count: 1,
    }),
    child("models/staging/shop", {
      failing_count: 1,
      description: "One model per table the shop's system records.",
    }),
    child("models/marts", { layer: "mart", undocumented_count: 1 }),
    child("models/utilities", { model_count: 1 }),
  ],
});

function seed(client: QueryClient) {
  client.setQueryData(folderIndexQuery.queryKey, INDEX);
}

/** The folder requests a page made, whether answered or not. */
const folderRequests = (client: QueryClient) =>
  client
    .getQueryCache()
    .getAll()
    .map((query) => query.queryKey)
    .filter(
      (key) =>
        key[0] === "catalog" &&
        typeof key[1] === "string" &&
        key[1].startsWith("model-folder"),
    );

const main = () => document.querySelector("main");
const sidebarTree = () =>
  document.querySelector("nav[aria-label='dbt model folders'] [role=tree]");
const hrefs = (selector: string) =>
  [...document.querySelectorAll(selector)].map((link) =>
    decodeURIComponent(link.getAttribute("href") ?? ""),
  );

it("opens on the project's counts and its folders by layer", async () => {
  await openAt("/catalog/models", seed);
  expect(main()?.querySelector("h1")?.textContent).toBe("dbt models");
  expect(main()?.querySelector(".md-facts")?.textContent).toContain(
    "6 models in 5 folders · last run",
  );
  expect(hrefs("main .md-facts a")).toEqual([
    "/catalog/models?only=failing",
    "/catalog/models?only=not_built",
  ]);
  expect(
    [...document.querySelectorAll("main .md-layer h2")].map(
      (heading) => heading.textContent,
    ),
  ).toEqual(["Staging", "Marts", "Other"]);
  // Staging is one folder, so the overview shows the folders inside it.
  expect(
    main()
      ?.querySelector("section[aria-label=Staging] h2 a")
      ?.getAttribute("href"),
  ).toBe("/catalog/models?path=models%2Fstaging");
  const shop = main()?.querySelector("section[aria-label=Staging] a.md-card");
  expect(shop?.getAttribute("href")).toBe(
    "/catalog/models?path=models%2Fstaging%2Fshop",
  );
  expect(shop?.textContent).toContain("2 models");
  expect(shop?.textContent).toContain("1 failing");
  expect(
    main()?.querySelector("a.md-card[href*='marts']")?.textContent,
  ).toContain("Tests pass");
});

it("shows a folder's README summary on its card, and nothing for a folder without one", async () => {
  await openAt("/catalog/models", seed);
  const shop = main()?.querySelector("section[aria-label=Staging] a.md-card");
  const lines = [...(shop?.children ?? [])].map((each) => each.textContent);
  // Under the "N models" line, before the health pills.
  expect(lines.slice(1, 3)).toEqual([
    "2 models",
    "One model per table the shop's system records.",
  ]);
  const marts = main()?.querySelector("a.md-card[href*='marts']");
  expect(marts?.querySelector(".md-card-description")).toBeNull();
});

it("shows a folder's whole README as Markdown at the top of its page, without raw HTML", async () => {
  await openAt("/catalog/models?path=models/staging", (client) => {
    seed(client);
    client.setQueryData(folderModelsQuery("models/staging").queryKey, {
      pages: [
        {
          ...STAGING,
          readme:
            "# staging\n\nOne folder per **source**, see [dbt](https://docs.getdbt.com).\n\n" +
            "- `stg_orders`: orders\n\n<script>alert(1)</script><b>bold</b>\n\n![x](https://example.com/x.png)\n\n" +
            "Next: [the marts](../marts/).",
        },
      ],
      pageParams: [0],
    });
  });
  const readme = main()?.querySelector(
    "section[aria-label='About this folder']",
  );
  expect(readme).not.toBeNull();
  // The page's own heading names the folder; the README's first heading is left out.
  expect(readme?.querySelector("h1")).toBeNull();
  expect(readme?.querySelector("strong")?.textContent).toBe("source");
  expect(readme?.querySelector("li code")?.textContent).toBe("stg_orders");
  expect(readme?.querySelector("a")?.getAttribute("href")).toBe(
    "https://docs.getdbt.com/",
  );
  expect(readme?.querySelector("script, b, img")).toBeNull();
  expect(readme?.textContent).not.toContain("alert");
  // A relative link points into the repository, so it reads as plain text.
  expect(readme?.textContent).toContain("Next: the marts.");
  expect(readme?.querySelectorAll("a")).toHaveLength(1);
  // It sits above the chips and the folder's models.
  const chips = main()?.querySelector(".md-chips");
  expect(
    readme &&
      chips &&
      readme.compareDocumentPosition(chips) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
});

it("shows a folder's README on a filtered page too, from one request for its first page", async () => {
  const { client } = await openAt(
    "/catalog/models?path=models/staging&only=failing",
    (client) => {
      seed(client);
      client.setQueryData(folderModelsQuery("models/staging").queryKey, {
        pages: [{ ...STAGING, readme: "# staging\n\nOne model per table." }],
        pageParams: [0],
      });
    },
  );
  expect(
    main()?.querySelector("section[aria-label='About this folder']")
      ?.textContent,
  ).toBe("One model per table.");
  expect(folderRequests(client)).toEqual([
    folderIndexQuery.queryKey,
    folderModelsQuery("models/staging").queryKey,
  ]);
});

it("opens a folder with the index and one request for its own models", async () => {
  const { client } = await openAt("/catalog/models?path=models/staging", seed);
  expect(folderRequests(client)).toEqual([
    folderIndexQuery.queryKey,
    folderModelsQuery("models/staging").queryKey,
  ]);
  close();
  const overview = await openAt("/catalog/models", seed);
  expect(folderRequests(overview.client)).toEqual([folderIndexQuery.queryKey]);
});

it("says a folder the reader cannot see is not in the project, filter or not", async () => {
  for (const address of [
    "/catalog/models?path=models/secret",
    "/catalog/models?path=models/secret&only=failing",
  ]) {
    const { client } = await openAt(address, seed);
    // The index already says the folder is not there, so its models are
    // never asked for.
    const own = client.getQueryState(
      folderModelsQuery("models/secret").queryKey,
    );
    expect(own?.fetchStatus ?? "idle", address).toBe("idle");
    expect(own?.dataUpdatedAt ?? 0, address).toBe(0);
    expect(own?.errorUpdatedAt ?? 0, address).toBe(0);
    const empty = main()?.querySelector("[data-empty-state]");
    expect(empty?.textContent).toContain("This folder is not in the project");
    expect(empty?.querySelector("a")?.getAttribute("href"), address).toBe(
      "/catalog/models",
    );
    close();
  }
});

it("shows a folder's chips, sub-folders and own models", async () => {
  await openAt("/catalog/models?path=models/staging", (client) => {
    seed(client);
    client.setQueryData(folderModelsQuery("models/staging").queryKey, {
      pages: [STAGING],
      pageParams: [0],
    });
  });
  // The heading is the folder's name; the sidebar shows where it sits.
  expect(main()?.querySelector("h1")?.textContent).toBe("staging");
  expect(main()?.querySelector(".page-note")?.textContent).toBe(
    "4 models in 1 folder · 1 model with failing tests",
  );
  expect(main()?.textContent).not.toContain("models/staging/");
  const chips = [...document.querySelectorAll("main .md-chips a")];
  expect(chips.map((chip) => chip.textContent)).toEqual([
    "All",
    "Failing tests1",
    "Not built in the last run1",
    "No description1",
  ]);
  expect(chips[0]?.getAttribute("aria-pressed")).toBe("true");
  expect(hrefs("main .md-chips a")[1]).toBe(
    "/catalog/models?path=models/staging&only=failing",
  );
  expect(hrefs("main a.md-card")).toEqual([
    "/catalog/models?path=models/staging/shop",
  ]);
  expect(hrefs("main a.md-name")).toEqual([
    "/catalog/lineage/dbt_model:stg_orders",
    "/catalog/lineage/dbt_model:stg_refunds",
  ]);
  const rows = [...document.querySelectorAll("main tbody tr")];
  expect(rows[1]?.textContent).toContain("No description");
  expect(rows[1]?.textContent).toContain("Not built in the last run");
  expect(rows[1]?.textContent).toContain("1 failing");
  expect(rows[0]?.textContent).toContain("3 pass");
  expect(main()?.querySelector("nav[aria-label=Breadcrumb]")).toBeNull();
  expect(main()?.querySelector("[role=tree], select")).toBeNull();
  expect(
    sidebarTree()
      ?.querySelector("[aria-current=page]")
      ?.closest("[role=treeitem]")
      ?.getAttribute("data-path"),
  ).toBe("models/staging");
});

it("lists every model below a folder that fails a check, grouped by folder", async () => {
  await openAt("/catalog/models?path=models&only=failing", (client) => {
    seed(client);
    client.setQueryData(folderModelsQuery("models").queryKey, {
      pages: [MODELS],
      pageParams: [0],
    });
    client.setQueryData(
      modelSearchQuery({ only: "failing", path: "models" }).queryKey,
      {
        pages: [
          {
            models: [
              model("stg_refunds", "models/staging", { failing: true }),
              model("stg_shop_items", "models/staging/shop", { failing: true }),
            ],
            total: 2,
            next_offset: null,
            catalog,
          },
        ],
        pageParams: [0],
      },
    );
  });
  expect(
    main()?.querySelector(".md-chips a[aria-pressed=true]")?.textContent,
  ).toContain("Failing tests");
  expect(main()?.querySelector("a.md-card")).toBeNull();
  expect(hrefs("main .md-group-link")).toEqual([
    "/catalog/models?path=models/staging",
    "/catalog/models?path=models/staging/shop",
  ]);
});

it("searches the whole project and groups hits by folder", async () => {
  await openAt("/catalog/models?q=orders", (client) => {
    seed(client);
    client.setQueryData(modelSearchQuery({ q: "orders" }).queryKey, {
      pages: [
        {
          models: [
            model("stg_orders", "models/staging"),
            model("fct_orders", "models/marts"),
          ],
          total: 2,
          next_offset: null,
          catalog,
        },
      ],
      pageParams: [0],
    });
  });
  expect(
    main()?.querySelector<HTMLInputElement>("input[type=search]")?.value,
  ).toBe("orders");
  expect(main()?.querySelector("[role=status]")?.textContent).toBe(
    "2 models in 2 folders",
  );
  expect(hrefs("main .md-group-link")).toEqual([
    "/catalog/models?path=models/staging",
    "/catalog/models?path=models/marts",
  ]);
});

it("says when a search finds nothing", async () => {
  await openAt("/catalog/models?q=zzz", (client) => {
    seed(client);
    client.setQueryData(modelSearchQuery({ q: "zzz" }).queryKey, {
      pages: [{ models: [], total: 0, next_offset: null, catalog }],
      pageParams: [0],
    });
  });
  expect(main()?.querySelector("[data-empty-state]")?.textContent).toContain(
    "No model matches zzz",
  );
});

it("opens and closes folders in the sidebar from the keyboard and remembers them", async () => {
  await openAt("/catalog/models", seed);
  const tree = sidebarTree();
  const items = () =>
    [...(tree?.querySelectorAll("[role=treeitem]") ?? [])] as HTMLElement[];
  expect(items().map((item) => item.dataset.path)).toEqual([
    "models",
    "models/staging",
    "models/marts",
    "models/utilities",
  ]);
  expect(items()[1]?.querySelector("[data-flagged]")).not.toBeNull();
  expect(items()[1]?.getAttribute("aria-expanded")).toBe("false");
  expect(items()[2]?.hasAttribute("aria-expanded")).toBe(false);
  const key = (target: HTMLElement | undefined, name: string) => {
    act(() => {
      target?.focus();
      target?.dispatchEvent(
        new KeyboardEvent("keydown", { key: name, bubbles: true }),
      );
    });
  };
  key(items()[0], "ArrowDown");
  expect(document.activeElement).toBe(items()[1]);
  key(items()[1], "ArrowRight");
  expect(items()[1]?.getAttribute("aria-expanded")).toBe("true");
  expect(items().map((item) => item.dataset.path)).toContain(
    "models/staging/shop",
  );
  expect(localStorage.getItem("mb-model-folders-open")).toContain(
    "models/staging",
  );
  key(items()[1], "ArrowLeft");
  expect(items()[1]?.getAttribute("aria-expanded")).toBe("false");
});

it("shows an empty project, loading and refusal", async () => {
  await openAt("/catalog/models", (client) => {
    client.setQueryData(
      folderIndexQuery.queryKey,
      answer("", [], [], {
        model_count: 0,
        project: { ...project, model_count: 0, folder_count: 0 },
      }),
    );
  });
  expect(main()?.querySelector("[data-empty-state]")?.textContent).toContain(
    "No dbt models yet",
  );
  close();
  await openAt("/catalog/models");
  expect(main()?.querySelector("[data-loading]")).not.toBeNull();
  close();
  await openAt("/catalog/models", (client) => {
    client
      .getQueryCache()
      .build(client, { queryKey: folderIndexQuery.queryKey })
      .setState({
        status: "error",
        error: new ApiError(403, "forbidden", "You may not read the catalog"),
      });
  });
  expect(main()?.querySelector("[role=alert]")?.textContent).toContain(
    "You may not read the catalog",
  );
});

it("folds a chain of single-child folders into one row", async () => {
  await openAt("/catalog/models", (client) => {
    client.setQueryData(
      folderIndexQuery.queryKey,
      answer("", [child("models", { model_count: 6, folder_count: 1 })], [], {
        descendants: [
          child("models", { model_count: 6, folder_count: 1 }),
          child("models/templates", { model_count: 6, folder_count: 1 }),
          child("models/templates/ecommerce", {
            model_count: 6,
            folder_count: 2,
          }),
          child("models/templates/ecommerce/marts", { model_count: 3 }),
          child("models/templates/ecommerce/staging", { model_count: 3 }),
        ],
      }),
    );
  });
  const rows = [
    ...(sidebarTree()?.querySelectorAll(":scope > [role=treeitem]") ?? []),
  ];
  expect(rows.map((row) => row.getAttribute("data-path"))).toEqual([
    "models/templates/ecommerce",
  ]);
  expect(rows[0]?.textContent).toBe("models/templates/ecommerce6");
});

it("opens and marks a model's folder on the model's own page", async () => {
  localStorage.removeItem("mb-model-folders-open");
  const { client } = await openAt(
    "/catalog/lineage/dbt_model:stg_orders",
    (client) => {
      seed(client);
      client.setQueryData(modelSearchQuery({ q: "stg_orders" }).queryKey, {
        pages: [
          {
            models: [model("stg_orders", "models/staging")],
            total: 1,
            next_offset: null,
            catalog,
          },
        ],
        pageParams: [0],
      });
    },
  );
  const marked = sidebarTree()?.querySelector("[aria-current=location]");
  expect(marked?.closest("[role=treeitem]")?.getAttribute("data-path")).toBe(
    "models/staging",
  );
  expect(
    sidebarTree()
      ?.querySelector("[data-path='models/staging']")
      ?.getAttribute("aria-expanded"),
  ).toBe("true");
  // The folder tree is one request, made beside the model search.
  expect(folderRequests(client)).toEqual([folderIndexQuery.queryKey]);
});
