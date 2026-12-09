import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { close, openAt, SHELL } from "../pages/test-open";
import { shellQuery } from "../pages/data";
import {
  HrefLink,
  KindLink,
  kindOfHref,
  pathOn,
  sectionOfPath,
  type Ui,
} from "./ui";

afterEach(close);

const ui = (off: Ui["sections"]["off"], links: Ui["links"] = {}): Ui => ({
  enabled: true,
  sections: { off },
  links,
});
const withUi = (value: Ui) => (client: QueryClient) => {
  client.setQueryData(shellQuery.queryKey, { ...SHELL, ui: value });
};
const nav = () => document.querySelector("nav[aria-label=Main]");
const hrefs = () =>
  [...document.querySelectorAll("a")].map((a) => a.getAttribute("href"));

it("reads a path's section from its first segment", () => {
  expect(sectionOfPath("/")).toBe("home");
  expect(sectionOfPath("/catalog/metrics/shop/orders")).toBe("catalog");
  expect(sectionOfPath("/settings/following")).toBe("settings");
  expect(sectionOfPath("/elsewhere")).toBeUndefined();
  expect(pathOn(ui(["catalog"]), "/catalog/terms")).toBe(false);
  expect(pathOn(ui(["catalog"]), "/goals")).toBe(true);
  expect(kindOfHref("/catalog/metrics/shop/net%20sales")).toEqual({
    kind: "metric",
    values: { dataset: "shop", name: "net sales" },
  });
});

it("shows the catalog in the navigation while it is on", async () => {
  await openAt("/");
  expect(nav()?.textContent).toContain("Catalog");
  expect(hrefs()).toContain("/search");
});

it("leaves an off section out of the navigation", async () => {
  await openAt("/", withUi(ui(["catalog", "search", "pages"])));
  expect(nav()).toBeNull();
  expect(hrefs()).not.toContain("/catalog");
  expect(hrefs()).not.toContain("/search");
  expect(hrefs().some((href) => href?.startsWith("/pages/"))).toBe(false);
  expect(hrefs()).toContain("/");
});

it("shows the not-found screen for a route of an off section", async () => {
  await openAt("/catalog/terms", withUi(ui(["catalog"])));
  expect(document.body.textContent).toContain("Page not found");
  close();
  await openAt("/search", withUi(ui(["home"])));
  expect(document.body.textContent).not.toContain("Page not found");
});

it("shows the not-found screen on navigation into an off section", async () => {
  const { router, client } = await openAt("/", withUi(ui(["saved"])));
  const added: string[] = [];
  const stop = client.getQueryCache().subscribe((event) => {
    if (event.type === "added")
      added.push(JSON.stringify(event.query.queryKey));
  });
  await act(async () => {
    await router.navigate({ to: "/saved" });
  });
  stop();
  expect(document.body.textContent).toContain("Page not found");
  // The off screen never drew, so it asked for nothing.
  expect(added).not.toContain(JSON.stringify(["saved", "list"]));
});

it("leaves the not-found screen without drawing the off screen behind it", async () => {
  const { router, client } = await openAt("/", withUi(ui(["saved"])));
  await act(async () => {
    await router.navigate({ to: "/saved" });
  });
  expect(document.body.textContent).toContain("Page not found");
  const added: string[] = [];
  const stop = client.getQueryCache().subscribe((event) => {
    if (event.type === "added")
      added.push(JSON.stringify(event.query.queryKey));
  });
  await act(async () => {
    await router.navigate({ to: "/" });
  });
  stop();
  expect(added).not.toContain(JSON.stringify(["saved", "list"]));
  expect(document.body.textContent).not.toContain("Page not found");
});

it("follows the shell when it arrives after the screen, and when it changes", async () => {
  const { client } = await openAt("/catalog/terms", (seeded) => {
    seeded.removeQueries({ queryKey: shellQuery.queryKey });
  });
  expect(document.body.textContent).not.toContain("Page not found");
  await act(async () => {
    client.setQueryData(shellQuery.queryKey, { ...SHELL, ui: ui(["catalog"]) });
    await new Promise((done) => setTimeout(done, 0));
  });
  expect(document.body.textContent).toContain("Page not found");
  await act(async () => {
    client.setQueryData(shellQuery.queryKey, { ...SHELL, ui: ui([]) });
    await new Promise((done) => setTimeout(done, 0));
  });
  expect(document.body.textContent).not.toContain("Page not found");
});

function metricLink(value: Ui) {
  const client = new QueryClient();
  client.setQueryData(shellQuery.queryKey, { ...SHELL, ui: value });
  const host = document.body.appendChild(document.createElement("div"));
  act(() => {
    createRoot(host).render(
      <QueryClientProvider client={client}>
        <KindLink
          kind="metric"
          values={{ dataset: "shop", name: "net sales" }}
          className="row"
          render={(content) => (
            <a href="/catalog/metrics/shop/net_sales" className="row">
              {content}
            </a>
          )}
        >
          Net sales
        </KindLink>
      </QueryClientProvider>,
    );
  });
  return host.firstElementChild;
}

it("links a metric in the app while the catalog is on", () => {
  expect(metricLink(ui([]))?.getAttribute("href")).toBe(
    "/catalog/metrics/shop/net_sales",
  );
});

it("links a metric to the project's template when the catalog is off", () => {
  const link = metricLink(
    ui(["catalog"], {
      metric: "https://docs.example.com/{dataset}/{name}",
    }),
  );
  expect(link?.tagName).toBe("A");
  expect(link?.getAttribute("href")).toBe(
    "https://docs.example.com/shop/net%20sales",
  );
  expect(link?.getAttribute("target")).toBeNull();
  expect(link?.getAttribute("rel")).toBe("noreferrer");
});

it("fills a nested path as the api does, segment by segment", () => {
  const client = new QueryClient();
  withUi(ui(["reports"], { report: "https://portal.example.com/r/{path}" }))(
    client,
  );
  const host = document.body.appendChild(document.createElement("div"));
  act(() => {
    createRoot(host).render(
      <QueryClientProvider client={client}>
        <KindLink
          kind="report"
          values={{ path: "sales/weekly ø/.." }}
          render={(content) => <b>{content}</b>}
        >
          Weekly
        </KindLink>
      </QueryClientProvider>,
    );
  });
  // linkTo in apps/api/src/services/links.ts gives the same address.
  expect(host.firstElementChild?.getAttribute("href")).toBe(
    "https://portal.example.com/r/sales/weekly%20%C3%B8/%2E%2E",
  );
});

it("shows a metric as plain text when the catalog is off and the link is null", () => {
  for (const links of [{ metric: null }, {}]) {
    const element = metricLink(ui(["catalog"], links));
    expect(element?.tagName).toBe("SPAN");
    expect(element?.textContent).toBe("Net sales");
    document.body.replaceChildren();
  }
});

function hrefLink(href: string | null) {
  const client = new QueryClient();
  client.setQueryData(shellQuery.queryKey, { ...SHELL, ui: ui([]) });
  const host = document.body.appendChild(document.createElement("div"));
  act(() => {
    createRoot(host).render(
      <QueryClientProvider client={client}>
        <HrefLink href={href} className="row">
          Net sales
        </HrefLink>
      </QueryClientProvider>,
    );
  });
  return host.firstElementChild;
}

it("shows a link the api resolved as it is: a template leaves the app, null is text", () => {
  const external = hrefLink("https://app.example.com/m/shop/net_sales");
  expect(external?.tagName).toBe("A");
  expect(external?.getAttribute("href")).toBe(
    "https://app.example.com/m/shop/net_sales",
  );
  expect(external?.getAttribute("rel")).toBe("noreferrer");
  const none = hrefLink(null);
  expect(none?.tagName).toBe("SPAN");
  expect(none?.textContent).toBe("Net sales");
});
