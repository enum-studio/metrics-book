import { expect, it } from "vitest";
import {
  alertLink,
  inboxLink,
  linkTo,
  resolveStored,
  storedTarget,
} from "./links.js";
import { DEFAULT_UI, type Ui } from "./ui.js";

const off = (sections: Ui["sections"]["off"], links: Ui["links"] = {}): Ui => ({
  enabled: true,
  sections: { off: sections },
  links,
});
const QUESTION = "0b6f7c2e-8d1a-4c3b-9e5f-2a7d4c6b8e01";
const METRIC_LINK = "/catalog/metrics/shop/sales";

it("links to our screen while the kind's section is served", () => {
  expect(linkTo(DEFAULT_UI, "metric", { dataset: "shop", name: "sales" })).toBe(
    "/catalog/metrics/shop/sales",
  );
  expect(linkTo(DEFAULT_UI, "question", { id: QUESTION })).toBe(
    `/questions/${QUESTION}`,
  );
  expect(linkTo(DEFAULT_UI, "page", { path: "management/profit" })).toBe(
    "/pages/management/profit",
  );
  // A template for a served section is not used: our screen wins.
  expect(
    linkTo(off([], { term: "https://wiki.example.com/{name}" }), "term", {
      name: "churn",
    }),
  ).toBe("/catalog/terms/churn");
});

it("renders the template while the section is off, and null without one", () => {
  const ui = off(["catalog", "questions", "reports"], {
    metric: "https://bi.example.com/m/{dataset}/{name}",
    question: null,
  });
  expect(linkTo(ui, "metric", { dataset: "shop", name: "sales" })).toBe(
    "https://bi.example.com/m/shop/sales",
  );
  // mb check admits a placeholder used twice.
  expect(
    linkTo(
      off(["catalog"], {
        metric: "https://bi.example.com/m/{dataset}/{name}?d={dataset}",
      }),
      "metric",
      { dataset: "shop", name: "sales" },
    ),
  ).toBe("https://bi.example.com/m/shop/sales?d=shop");
  expect(linkTo(ui, "question", { id: QUESTION })).toBeNull();
  expect(linkTo(ui, "report", { path: "weekly" })).toBeNull();
  expect(linkTo(ui, "dataset", { name: "shop" })).toBeNull();
  const nothing = { ...DEFAULT_UI, enabled: false };
  expect(linkTo(nothing, "metric", { dataset: "a", name: "b" })).toBeNull();
});

it("encodes each placeholder as one segment and {path} segment by segment", () => {
  const ui = off(["catalog", "pages"], {
    term: "https://wiki.example.com/t/{name}?from=mb",
    page: "https://bi.example.com/p/{path}",
  });
  expect(linkTo(ui, "term", { name: "net sales/day ø" })).toBe(
    "https://wiki.example.com/t/net%20sales%2Fday%20%C3%B8?from=mb",
  );
  expect(linkTo(ui, "term", { name: ".." })).toBe(
    "https://wiki.example.com/t/%2E%2E?from=mb",
  );
  expect(linkTo(ui, "page", { path: "management/profit by market/ø" })).toBe(
    "https://bi.example.com/p/management/profit%20by%20market/%C3%B8",
  );
  expect(linkTo(ui, "page", { path: "a/../b" })).toBe(
    "https://bi.example.com/p/a/%2E%2E/b",
  );
  expect(linkTo(DEFAULT_UI, "term", { name: "a/b c" })).toBe(
    "/catalog/terms/a%2Fb%20c",
  );
});

it("refuses a template mb check would refuse: not https or wrong placeholders", () => {
  for (const template of [
    "http://bi.example.com/m/{dataset}/{name}",
    "javascript:alert(1)//{dataset}{name}",
    "//bi.example.com/m/{dataset}/{name}",
    "https://{dataset}/{name}",
    "https://bi.example.com/m/{name}",
    "https://bi.example.com/m/{dataset}/{name}/{id}",
    "https://bi.example.com/m/{dataset}/{dataset}",
    "https://bi.example.com/m/{dataset}/{name:>9}",
    "https://bi.example.com/m/{{dataset}}/{name}",
  ])
    expect(
      linkTo(off(["catalog"], { metric: template }), "metric", {
        dataset: "shop",
        name: "sales",
      }),
    ).toBeNull();
});

it("resolves a stored notification link by its kind and key", () => {
  expect(storedTarget("/catalog/metrics/shop/sales")).toEqual({
    kind: "metric",
    key: { dataset: "shop", name: "sales" },
  });
  expect(storedTarget(`/questions/${QUESTION}`)).toEqual({
    kind: "question",
    key: { id: QUESTION },
  });
  expect(storedTarget("/inbox")).toEqual({ kind: "inbox", key: {} });
  expect(resolveStored(DEFAULT_UI, "/catalog/metrics/shop/sales").link).toBe(
    "/catalog/metrics/shop/sales",
  );
  const ui = off(["catalog", "inbox", "questions"], {
    metric: "https://bi.example.com/m/{dataset}/{name}",
  });
  expect(resolveStored(ui, "/catalog/metrics/shop/sales")).toEqual({
    link: "https://bi.example.com/m/shop/sales",
    link_target: { kind: "metric", key: { dataset: "shop", name: "sales" } },
  });
  expect(resolveStored(ui, `/questions/${QUESTION}`).link).toBeNull();
  expect(resolveStored(ui, "/inbox")).toEqual({
    link: null,
    link_target: { kind: "inbox", key: {} },
  });
  expect(inboxLink(DEFAULT_UI)).toBe("/inbox");
  expect(alertLink(DEFAULT_UI, "margin_low", METRIC_LINK)).toEqual({
    link: "/settings/alerts?alert=margin_low",
    link_target: { kind: "alert", key: { name: "margin_low" } },
  });
  expect(alertLink(off(["settings"]), "margin_low", METRIC_LINK)).toEqual({
    link: METRIC_LINK,
    link_target: { kind: "metric", key: { dataset: "shop", name: "sales" } },
  });
});
