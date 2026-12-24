import type * as apiClient from "../api/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ExportHold, ExportMenu } from "./export-menu";
import { STANDARD_LAYOUT } from "./test-layouts";

vi.mock("../api/client", async (importOriginal) => {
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
type Props = ComponentProps<typeof ExportMenu>;
const original: Props = {
  signedIn: true,
  page: {
    path: "sales/overview",
    title: "Sales",
    subtitle: "",
    family: null,
    kind: "dashboard",
    layout_definition: STANDARD_LAYOUT,
    filters: ["country"],
    parameter: null,
    sections: [],
    exports: ["markdown", "pdf"],
    csv: true,
  },
  filters: { country: "DK" },
  theme: "light",
  present: () => undefined,
};
const changed: Record<string, Props> = {
  page: { ...original, page: { ...original.page, path: "sales/detail" } },
  parameter: {
    ...original,
    page: {
      ...original.page,
      parameter: {
        name: "partner",
        dimension: "partners.partner",
        value: "P-2",
      },
    },
  },
  filters: { ...original, filters: { country: "SE" } },
  theme: { ...original, theme: "dark" },
};
let root: Root | undefined;
let client: QueryClient | undefined;
function show(props: Props) {
  if (root === undefined) {
    document.body.replaceChildren(document.createElement("div"));
    root = createRoot(document.body.firstElementChild ?? document.body);
    client = new QueryClient();
  }
  const activeRoot = root;
  const activeClient = client;
  if (activeClient === undefined) throw new Error("Missing query client");
  act(() => {
    activeRoot.render(
      <QueryClientProvider client={activeClient}>
        <ExportMenu {...props} />
      </QueryClientProvider>,
    );
  });
}
function click(text: string) {
  const button = [...document.querySelectorAll("button")].find(
    (entry) => entry.textContent === text,
  );
  if (button === undefined) throw new Error(`Missing button ${text}`);
  act(() => {
    button.click();
  });
}
async function settled(check: () => void) {
  await act(async () => {
    await vi.waitFor(check);
  });
}
// A desktop width: the menu opens as an anchored panel, not a phone sheet.
beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
});
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  client?.clear();
  client = undefined;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each(Object.entries(changed))(
  "removes and revokes a completed download when %s changes",
  async (_name, props) => {
    vi.stubGlobal("fetch", () => Promise.resolve(new Response("old PDF")));
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:old");
    const revoke = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => undefined);
    show(original);
    click("Export");
    click("PDF");
    await settled(() => {
      expect(document.querySelector("a[download]")).not.toBeNull();
    });
    expect(document.querySelector("a[download]")?.getAttribute("href")).toBe(
      "blob:old",
    );
    show(props);
    expect(document.querySelector("a[download]")).toBeNull();
    expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:old");
    expect(document.querySelector('[role="status"]')).toBeNull();
  },
);

it.each(Object.entries(changed))(
  "ignores a late enqueue response after %s changes",
  async (_name, props) => {
    const enqueue = Promise.withResolvers<Response>();
    const requests: Request[] = [];
    vi.stubGlobal("fetch", (request: Request) => {
      requests.push(request);
      return enqueue.promise;
    });
    show(original);
    click("Export");
    click("PDF");
    await settled(() => {
      expect(requests).toHaveLength(1);
    });
    show(props);
    await act(async () => {
      enqueue.resolve(
        Response.json(
          { export_id: "old-job", status: "pending" },
          { status: 202 },
        ),
      );
      await enqueue.promise;
    });
    expect(requests.map((request) => request.method)).toEqual(["POST"]);
    expect(document.querySelector("a[download]")).toBeNull();
    expect(document.querySelector('[role="status"]')).toBeNull();
  },
);

it.each(Object.entries(changed))(
  "cancels old job polling after %s changes",
  async (_name, props) => {
    const download = Promise.withResolvers<Response>();
    const polls: Request[] = [];
    vi.stubGlobal("fetch", (request: Request) => {
      if (request.method === "POST")
        return Promise.resolve(
          Response.json(
            { export_id: "old-job", status: "pending" },
            { status: 202 },
          ),
        );
      polls.push(request);
      return download.promise;
    });
    show(original);
    click("Export");
    click("PDF");
    await settled(() => {
      expect(polls).toHaveLength(1);
    });
    show(props);
    expect(polls[0]?.signal.aborted).toBe(true);
    await act(async () => {
      download.resolve(new Response("old PDF"));
      await download.promise;
    });
    expect(document.querySelector("a[download]")).toBeNull();
    expect(document.querySelector('[role="status"]')).toBeNull();
  },
);

it("opens the demo formats without a request and sends the selected period and comparison only on choice", async () => {
  const requests: Request[] = [];
  vi.stubGlobal("fetch", (request: Request) => {
    requests.push(request);
    return Promise.resolve(new Response("# Acquisition"));
  });
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:acquisition");
  const save = vi
    .spyOn(HTMLAnchorElement.prototype, "click")
    .mockImplementation(() => undefined);
  const filters = { period: "last_month", compare: "prior_period" };
  show({
    ...original,
    signedIn: false,
    filters,
    page: {
      ...original.page,
      path: "management/acquisition",
      exports: ["present", "markdown", "pdf", "pptx"],
    },
  });
  click("Export");
  expect(
    document.querySelector('[aria-label="Export formats"]')?.textContent,
  ).toBe("PresentMarkdown");
  expect(requests).toHaveLength(0);
  click("Markdown");
  await settled(() => {
    expect(
      document.querySelector("a[download]")?.getAttribute("download"),
    ).toBe("management-acquisition.md");
  });
  expect(requests).toHaveLength(1);
  expect(save).toHaveBeenCalledOnce();
  expect(await requests[0]?.json()).toMatchObject({
    format: "markdown",
    filters,
  });
});

it("stays open when a real click focuses the trigger and the panel takes focus", () => {
  // A picture is a block's, from its own download: the page's menu leaves it out.
  show({
    ...original,
    page: { ...original.page, exports: ["markdown", "pdf", "png"] },
  });
  const trigger = [...document.querySelectorAll("button")].find(
    (entry) => entry.textContent === "Export",
  );
  if (trigger === undefined) throw new Error("Missing button Export");
  // A pointer click focuses the button before its click handler runs.
  act(() => {
    trigger.focus();
    trigger.click();
  });
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  const formats = document.querySelector('[aria-label="Export formats"]');
  expect(formats?.textContent).toBe("MarkdownPDF");
  expect(formats?.contains(document.activeElement)).toBe(true);
});

it("downloads a page's only format from one button, then leaves the file's link", async () => {
  const requests: Request[] = [];
  vi.stubGlobal("fetch", (request: Request) => {
    requests.push(request);
    return Promise.resolve(new Response("the PDF"));
  });
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:report");
  const save = vi
    .spyOn(HTMLAnchorElement.prototype, "click")
    .mockImplementation(() => undefined);
  show({ ...original, page: { ...original.page, exports: ["pdf"] } });
  click("Download PDF");
  await settled(() => {
    expect(
      document.querySelector("a[download]")?.getAttribute("download"),
    ).toBe("sales-overview.pdf");
  });
  expect(save).toHaveBeenCalledOnce();
  expect(requests).toHaveLength(1);
  expect(await requests[0]?.json()).toMatchObject({ format: "pdf" });
  // The link stands where the button did, with only its own dismissal.
  expect(
    [...document.querySelectorAll("button")].map((button) =>
      button.getAttribute("aria-label"),
    ),
  ).toEqual(["Dismiss download"]);
});

function dismiss(name: string) {
  const button = document.querySelector<HTMLButtonElement>(
    `[aria-label="${name}"]`,
  );
  if (button === null) throw new Error(`Missing button ${name}`);
  act(() => {
    button.focus();
    button.click();
  });
}
const refuse = () =>
  Promise.resolve(Response.json({ message: "Refused" }, { status: 422 }));

it("dismisses a refusal, once announced, and puts the focus on Export", async () => {
  vi.stubGlobal("fetch", refuse);
  show(original);
  click("Export");
  click("PDF");
  await settled(() => {
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
  });
  expect(document.querySelectorAll('[role="alert"]')).toHaveLength(1);
  dismiss("Dismiss error");
  await settled(() => {
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(document.activeElement?.textContent).toBe("Export");
  });
});

it("dismisses a ready file and gives a single format its button back", async () => {
  vi.stubGlobal("fetch", () => Promise.resolve(new Response("the PDF")));
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:report");
  const revoke = vi
    .spyOn(URL, "revokeObjectURL")
    .mockImplementation(() => undefined);
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(
    () => undefined,
  );
  show({ ...original, page: { ...original.page, exports: ["pdf"] } });
  click("Download PDF");
  await settled(() => {
    expect(document.querySelector("a[download]")).not.toBeNull();
  });
  dismiss("Dismiss download");
  await settled(() => {
    expect(document.querySelector("a[download]")).toBeNull();
    expect(document.activeElement?.textContent).toBe("Download PDF");
  });
  expect(document.activeElement?.tagName).toBe("BUTTON");
  expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:report");
});

it("does not bring a refusal back when the filters return to what they were", async () => {
  vi.stubGlobal("fetch", refuse);
  show(original);
  click("Export");
  click("PDF");
  await settled(() => {
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
  });
  show({ ...original, filters: { country: "SE" } });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  show(original);
  expect(document.querySelector('[role="alert"]')).toBeNull();
});

it("keeps the wait and saves the file once when a layout moves the menu", async () => {
  const file = Promise.withResolvers<Response>();
  vi.stubGlobal("fetch", (request: Request) =>
    request.method === "POST"
      ? Promise.resolve(
          Response.json(
            { export_id: "job", status: "pending" },
            { status: 202 },
          ),
        )
      : file.promise,
  );
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:moved");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
  const save = vi
    .spyOn(HTMLAnchorElement.prototype, "click")
    .mockImplementation(() => undefined);
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  client = new QueryClient();
  const held = client;
  /** Another element around the menu mounts it again, as another row does. */
  const at = (Row: "div" | "section") => {
    act(() => {
      root?.render(
        <QueryClientProvider client={held}>
          <ExportHold {...original}>
            <Row>
              <ExportMenu {...original} />
            </Row>
          </ExportHold>
        </QueryClientProvider>,
      );
    });
  };
  at("div");
  click("Export");
  click("PDF");
  await settled(() => {
    expect(document.querySelector('[role="status"]')).not.toBeNull();
  });
  at("section");
  expect(document.querySelector('section [role="status"]')).not.toBeNull();
  await act(async () => {
    file.resolve(new Response("the PDF"));
    await file.promise;
  });
  await settled(() => {
    expect(document.querySelector("section a[download]")).not.toBeNull();
  });
  at("div");
  expect(document.querySelector("div a[download]")?.getAttribute("href")).toBe(
    "blob:moved",
  );
  expect(save).toHaveBeenCalledOnce();
});

it("asks for a finished export once, however stale the answers turn", async () => {
  const requests: string[] = [];
  vi.stubGlobal("fetch", (request: Request) => {
    requests.push(request.method);
    return Promise.resolve(
      request.method === "POST"
        ? Response.json(
            { export_id: "job", status: "pending" },
            { status: 202 },
          )
        : new Response("the PDF"),
    );
  });
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:once");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
  const save = vi
    .spyOn(HTMLAnchorElement.prototype, "click")
    .mockImplementation(() => undefined);
  show(original);
  click("Export");
  click("PDF");
  await settled(() => {
    expect(document.querySelector("a[download]")).not.toBeNull();
  });
  await act(async () => {
    await client?.invalidateQueries();
  });
  expect(requests).toEqual(["POST", "GET"]);
  expect(save).toHaveBeenCalledOnce();
});
