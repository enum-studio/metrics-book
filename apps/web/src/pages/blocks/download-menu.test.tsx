import type * as apiClient from "../../api/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PageDefinition } from "../definition-context";
import type { Page } from "../data";
import { BlockCsv, CsvLines } from "./block-csv";
import { PictureScope, picturable } from "./block-image";
import { fileName } from "../../shell/save-file";
import { BlockChoicesContext, useBlockView } from "../block-choices";
import { BlockIdContext } from "../page-read";
import { NothingDrawn } from "../../shell/states";
import { Presenting, PreviewIdentity } from "../preview-context";
import { DownloadCsv } from "./download-csv";

vi.mock("../../api/client", async (importOriginal) => {
  const original = await importOriginal<typeof apiClient>();
  return {
    ...original,
    api: original.createApi({
      baseUrl: "http://api.test",
      fetch: (request) => fetch(request),
    }),
  };
});

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
const saved: { name: string; file: Blob | undefined }[] = [];
let written: Blob | undefined;

// A desktop width: the menu opens as an anchored panel, not a phone sheet.
beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  vi.spyOn(URL, "createObjectURL").mockImplementation((file) => {
    written = file instanceof Blob ? file : undefined;
    return "blob:test";
  });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    saved.push({ name: this.download, file: written });
  });
});
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  saved.length = 0;
  written = undefined;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Draws the block, or draws it again where it already stands. */
function show(
  scope: PictureScope | undefined,
  exports: Page["exports"],
  csv = true,
) {
  root ??= createRoot(document.body.appendChild(document.createElement("div")));
  const page = { csv, exports } as Page;
  // As the page's content offers it: only a block the page lets out as png.
  const picture = picturable(page, "kpi_tiles", {})
    ? { place: "0.1", name: "Visits" }
    : undefined;
  act(() => {
    root?.render(
      <PageDefinition.Provider value={page}>
        <PictureScope.Provider value={scope}>
          <div data-block-id="0.1">
            <BlockCsv name="Visits" inputs={{}} picture={picture}>
              <CsvLines
                headings={["metric", "value"]}
                lines={[["Visits", 3]]}
              />
            </BlockCsv>
          </div>
        </PictureScope.Provider>
      </PageDefinition.Provider>,
    );
  });
}

/** The header naming whom the api read an answer for. */
const readFor = (who = "person:viewer") => ({ "x-answered-for": `${who}:1` });

const SCOPE: PictureScope = {
  person: "person:viewer",
  path: "sales/overview",
  filters: { country: "DK", "trend.visits.grain": "week" },
  theme: "dark",
};

function open() {
  const trigger = document.querySelector<HTMLButtonElement>("[data-download]");
  expect(trigger?.title).toBe("Download");
  act(() => {
    trigger?.click();
  });
  return [
    ...document.querySelectorAll<HTMLElement>(
      '[aria-label="Download formats"] .opt-row',
    ),
  ];
}

it("opens a menu of the block's picture and its CSV, and the CSV item still writes the file", async () => {
  show(SCOPE, ["pdf", "png"]);
  const items = open();
  expect(items.map((item) => item.textContent)).toEqual([
    "Download image",
    "Download CSV",
  ]);
  act(() => {
    document.querySelector<HTMLButtonElement>("[data-csv]")?.click();
  });
  expect(saved.map(({ name }) => name)).toEqual(["Visits.csv"]);
  expect(await saved[0]?.file?.text()).toBe("metric,value\r\nVisits,3\r\n");
  // The menu closes on its choice.
  expect(document.querySelector("[data-csv]")).toBeNull();
});

it("still opens with the CSV alone where the page leaves out png or no one is signed in", () => {
  show(SCOPE, ["pdf"]);
  expect(open().map((item) => item.textContent)).toEqual(["Download CSV"]);
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  show(undefined, ["pdf", "png"]);
  expect(open().map((item) => item.textContent)).toEqual(["Download CSV"]);
});

it("offers the picture alone where the page turns CSV off", () => {
  show(SCOPE, ["pdf", "png"], false);
  expect(open().map((item) => item.textContent)).toEqual(["Download image"]);
});

/** A trend's metric choice, on its second. */
function SecondMetric() {
  const [, choose] = useBlockView("trend", "metric");
  return (
    <button
      type="button"
      data-second
      onClick={() => {
        choose("shop.orders");
      }}
    />
  );
}

it("names in the picture's request how its reader has the block, and no other block's choice", async () => {
  const bodies: { filters: Record<string, unknown> }[] = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    bodies.push((await request.json()) as (typeof bodies)[number]);
    return Response.json(
      { error: "pages.export_too_many", message: "Wait for one to finish." },
      { status: 429 },
    );
  });
  vi.stubGlobal("innerWidth", 1440);
  const page = { csv: false, exports: ["png"] } as unknown as Page;
  const shown = new Map<string, string | readonly string[]>([
    ["table.0.2.sort", "orders"],
  ]);
  const choices = { chosen: {}, shown };
  root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => {
    root?.render(
      <PageDefinition.Provider value={page}>
        <PictureScope.Provider value={SCOPE}>
          <BlockChoicesContext.Provider value={choices}>
            <BlockIdContext.Provider value="0.1">
              <BlockCsv
                name="Visits"
                inputs={{}}
                picture={{ place: "0.1", name: "Visits" }}
              >
                <SecondMetric />
              </BlockCsv>
            </BlockIdContext.Provider>
          </BlockChoicesContext.Provider>
        </PictureScope.Provider>
      </PageDefinition.Provider>,
    );
  });
  const ask = async () => {
    open();
    act(() => {
      document.querySelector<HTMLButtonElement>("[data-image]")?.click();
    });
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    act(() => {
      document.querySelector<HTMLButtonElement>("[data-download]")?.click();
    });
  };
  await ask();
  act(() => {
    document.querySelector<HTMLButtonElement>("[data-second]")?.click();
  });
  await ask();
  // As the page opens it, a block sends no choice of its own.
  expect(bodies.map(({ filters }) => filters)).toEqual([
    SCOPE.filters,
    { ...SCOPE.filters, "trend.0.1.metric": "shop.orders" },
  ]);
  expect(bodies[1]).toMatchObject({ window_width: 1440 });
});

it.each([true, false])(
  "offers a drawn block without a CSV its picture, and one that drew nothing no download, with csv %s",
  (csv) => {
    const page = { csv, exports: ["png"] } as unknown as Page;
    const block = (place: string, drawn: ReactNode) => (
      <BlockCsv name="Block" inputs={{}} picture={{ place, name: "Block" }}>
        <div data-place={place}>{drawn}</div>
      </BlockCsv>
    );
    root = createRoot(document.body.appendChild(document.createElement("div")));
    act(() => {
      root?.render(
        <PageDefinition.Provider value={page}>
          <PictureScope.Provider value={SCOPE}>
            {block("0.0", "A statement, an equation or a drawn pivot")}
            {block("0.1", <NothingDrawn />)}
          </PictureScope.Provider>
        </PageDefinition.Provider>,
      );
    });
    expect(document.querySelectorAll("[data-download]")).toHaveLength(1);
    expect(open().map((item) => item.textContent)).toEqual(["Download image"]);
  },
);

it("queues the block's picture with the page's filters and theme, then saves it", async () => {
  const requests: { method: string; url: string; body: unknown }[] = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    requests.push({
      method: request.method,
      url: request.url,
      body: request.method === "POST" ? await request.json() : undefined,
    });
    return request.method === "POST"
      ? Response.json(
          { export_id: "job-1", status: "pending" },
          { status: 202, headers: readFor() },
        )
      : new Response("png", {
          headers: { ...readFor(), "content-type": "image/png" },
        });
  });
  // jsdom lays nothing out: the block is 343 pixels wide, a phone's.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    () => ({ width: 343 }) as DOMRect,
  );
  show(SCOPE, ["pdf", "png"]);
  open();
  const image = document.querySelector<HTMLButtonElement>("[data-image]");
  act(() => {
    image?.click();
  });
  expect(image?.textContent).toBe("Preparing image…");
  expect(image?.disabled).toBe(true);
  await act(async () => {
    await vi.waitFor(
      () => {
        expect(saved).toHaveLength(1);
      },
      { timeout: 3000 },
    );
  });
  expect(requests.map(({ method }) => method)).toEqual(["POST", "GET"]);
  expect(new URL(requests[0]?.url ?? "").pathname).toMatch(
    /^\/api\/v1\/pages\/sales(%2F|\/)overview\/export$/u,
  );
  expect(requests[0]?.body).toEqual({
    format: "png",
    block: "0.1",
    // The block's own width on the reader's screen, and their theme.
    width: 343,
    window_width: 1024,
    filters: { country: "DK", "trend.visits.grain": "week" },
    theme: "dark",
  });
  expect(new URL(requests[1]?.url ?? "").pathname).toBe(
    "/api/v1/page-exports/job-1",
  );
  expect(saved[0]?.name).toBe("Visits.png");
  expect(await saved[0]?.file?.text()).toBe("png");
});

it("drops a picture asked for a theme no longer shown, and can make the next one", async () => {
  const signals: AbortSignal[] = [];
  vi.stubGlobal("fetch", (request: Request) => {
    signals.push(request.signal);
    return new Promise<Response>(() => undefined);
  });
  const status = () => document.querySelector('[role="status"]')?.textContent;
  const image = () => document.querySelector<HTMLButtonElement>("[data-image]");
  show(SCOPE, ["png"]);
  open();
  act(() => {
    image()?.click();
  });
  await vi.waitFor(() => {
    expect(signals).toHaveLength(1);
  });
  expect(status()).toBe("Preparing image…");
  show({ ...SCOPE, theme: "light" }, ["png"]);
  expect(signals[0]?.aborted).toBe(true);
  expect(status()).toBeUndefined();
  expect(image()?.disabled).toBe(false);
  expect(document.querySelector("[data-download]")?.getAttribute("title")).toBe(
    "Download",
  );
  act(() => {
    image()?.click();
  });
  await vi.waitFor(() => {
    expect(signals).toHaveLength(2);
  });
  expect(saved).toEqual([]);
});

it.each([1, 2])(
  "never saves a picture whose answer %i was read for someone else",
  async (which) => {
    let answers = 0;
    vi.stubGlobal("fetch", (request: Request) => {
      answers += 1;
      const headers = readFor(
        answers === which ? "person:other" : "person:viewer",
      );
      return Promise.resolve(
        request.method === "POST"
          ? Response.json(
              { export_id: "job-1", status: "pending" },
              { status: 202, headers },
            )
          : new Response("png", { headers }),
      );
    });
    show(SCOPE, ["pdf", "png"]);
    open();
    act(() => {
      document.querySelector<HTMLButtonElement>("[data-image]")?.click();
    });
    // State set while act runs shows once it ends: wait on the answers inside.
    await act(async () => {
      await vi.waitFor(
        () => {
          expect(answers).toBe(which);
        },
        { timeout: 3000 },
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      "not read for the person on this screen",
    );
    expect(answers).toBe(which);
    expect(saved).toEqual([]);
  },
);

it("says why a picture could not be made, in the api's words", async () => {
  vi.stubGlobal("fetch", () =>
    Promise.resolve(
      Response.json(
        {
          error: "pages.export_block_left_out",
          message: "The block at 0.1 cannot be downloaded as a picture.",
        },
        { status: 403 },
      ),
    ),
  );
  show(SCOPE, ["pdf", "png"]);
  open();
  act(() => {
    document.querySelector<HTMLButtonElement>("[data-image]")?.click();
  });
  // State set while act runs shows once it ends, so wait out the request first.
  await act(() => new Promise((resolve) => setTimeout(resolve, 100)));
  expect(document.querySelector('[role="alert"]')?.textContent).toContain(
    "cannot be downloaded as a picture",
  );
  expect(saved).toEqual([]);
});

it("keeps the suggestion of an error shown with the menu closed", async () => {
  vi.stubGlobal("fetch", () =>
    Promise.resolve(
      Response.json(
        {
          error: "pages.export_too_many",
          message: "Three of your downloads are waiting.",
          suggestion: "Ask again when one is done.",
        },
        { status: 429 },
      ),
    ),
  );
  show(SCOPE, ["pdf", "png"]);
  open();
  act(() => {
    document.querySelector<HTMLButtonElement>("[data-image]")?.click();
  });
  await act(() => new Promise((resolve) => setTimeout(resolve, 100)));
  act(() => {
    document.querySelector<HTMLButtonElement>("[data-download]")?.click();
  });
  expect(document.querySelector("[data-csv]")).toBeNull();
  expect(document.body.textContent).toContain("Ask again when one is done.");
});

it.each(["service_account", "person"] as const)(
  "draws no icon for the renderer's %s, and keeps the file's link for a slide's notes",
  (identity) => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    act(() => {
      root?.render(
        <PageDefinition.Provider
          value={{ csv: true, exports: ["png"] } as unknown as Page}
        >
          <PreviewIdentity.Provider value={identity}>
            <BlockCsv name="Visits" inputs={{}}>
              <CsvLines headings={["metric"]} lines={[["Visits"]]} />
            </BlockCsv>
            <QueryClientProvider client={new QueryClient()}>
              <DownloadCsv csv="/api/v1/query-results/stored.csv" />
            </QueryClientProvider>
          </PreviewIdentity.Provider>
        </PageDefinition.Provider>,
      );
    });
    expect(document.querySelector("button, svg")).toBeNull();
    // page_powerpoint_capture.py reads the first a[download] of a block.
    const link = document.querySelector<HTMLAnchorElement>("a[download]");
    expect(link?.getAttribute("href")).toBe("/api/v1/query-results/stored.csv");
    expect(link?.hidden).toBe(true);
  },
);

it("draws no icon in Present, with a picture and a CSV to offer", () => {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => {
    root?.render(
      <PageDefinition.Provider
        value={{ csv: true, exports: ["png"] } as unknown as Page}
      >
        <PictureScope.Provider value={SCOPE}>
          <Presenting.Provider value={true}>
            <BlockCsv
              name="Visits"
              inputs={{}}
              picture={{ place: "0.1", name: "Visits" }}
            >
              <CsvLines headings={["metric"]} lines={[["Visits"]]} />
            </BlockCsv>
            <QueryClientProvider client={new QueryClient()}>
              <DownloadCsv csv="/api/v1/query-results/stored.csv" />
            </QueryClientProvider>
          </Presenting.Provider>
        </PictureScope.Provider>
      </PageDefinition.Provider>,
    );
  });
  expect(document.querySelector("[data-download], a[download]")).toBeNull();
});

it("names a file without what a file name cannot hold, for a picture and a drawing's CSV alike", () => {
  expect(fileName('Sales / UK: "best"?.csv')).toBe("Sales   UK   best .csv");
});
