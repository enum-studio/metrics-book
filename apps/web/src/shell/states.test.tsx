import { act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it } from "vitest";
import { accountQueryReference } from "../api/account-reference";
import { ApiError, failed } from "../api/client";
import { EmptyState, ErrorState, Loading, RefusalState } from "./states";
import { Refused } from "../admin/ui";

it("shows the query engine's long message inside a wrapping, bounded box", () => {
  const aql = `explore { dimensions { c: ${"fct_orders_base__orders.".repeat(40)}shipping_country_code } filters { x == } }`;
  const engine = `compile AQL for dataset "ecommerce_sales": Syntax error. \n> 1 | ${aql}\n    | ${" ".repeat(aql.length)}^\n\nExpected one of the following: ${"'!', '(', ".repeat(80)}`;
  for (const error of [
    failed(400, {
      error: "invalid_query",
      message:
        "The query engine refused the query (query_invalid). Its message is in detail.",
      field: "aql",
      value: null,
      rule: null,
      suggestion: "Fix the AQL where detail.diagnostics points.",
      detail: { code: "query_invalid", message: engine },
    }),
    failed(502, {
      error: "engine_unavailable",
      message: "The query engine did not answer.",
      detail: { code: "internal_server_error", message: engine },
    }),
  ]) {
    const body = show(
      error.status === 400 ? (
        <RefusalState error={error} />
      ) : (
        <ErrorState error={error} />
      ),
    );
    const box = body.querySelector<HTMLElement>("[data-engine-detail]");
    // The whole message, line breaks kept, for an agent or a person to fix.
    expect(box?.textContent).toBe(engine);
    expect(box?.tagName).toBe("PRE");
    // It wraps every long word and scrolls inside its own bounded box, so
    // no width from 375 to 1920 is pushed wider than the page.
    for (const name of [
      "whitespace-pre-wrap",
      "[overflow-wrap:anywhere]",
      "max-w-full",
      "min-w-0",
      "overflow-auto",
      "max-h-64",
    ])
      expect(box?.classList.contains(name), name).toBe(true);
    expect(box?.closest("section")?.className).toContain("max-w-(--measure)");
    document.body.replaceChildren();
  }
});

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
afterEach(() => {
  document.body.replaceChildren();
});

function show(element: ReactElement) {
  act(() => {
    createRoot(document.body.appendChild(document.createElement("div"))).render(
      element,
    );
  });
  return document.body;
}

it("names what is empty and the one thing to do", () => {
  const body = show(
    <EmptyState title="No pages">Add one to shell.yml.</EmptyState>,
  );
  expect(body.querySelector("[data-empty-state]")?.textContent).toContain(
    "Add one to shell.yml.",
  );
});

it("says what is loading", () => {
  const body = show(<Loading what="the rail" />);
  expect(body.querySelector("[data-loading]")?.textContent).toBe(
    "Loading the rail",
  );
});

it("says what went wrong as an alert", () => {
  const body = show(
    <ErrorState error={new ApiError(500, "unknown", "The shell failed.")} />,
  );
  expect(body.querySelector("[role=alert]")?.textContent).toContain(
    "The shell failed.",
  );
});

it("gives a refusal's rule and the suggestion that would pass", () => {
  const body = show(
    <RefusalState
      error={
        new ApiError(
          403,
          "forbidden",
          "You cannot read this metric.",
          undefined,
          undefined,
          {
            field: "metric",
            value: "orders",
            rule: "Badges follow the metric's access.",
            suggestion: "Ask an admin for the sales role.",
          },
        )
      }
    />,
  );
  const refusal = body.querySelector("[data-refusal]");
  expect(refusal?.getAttribute("role")).toBe("alert");
  expect(refusal?.textContent).toContain("Badges follow the metric's access.");
  expect(refusal?.textContent).toContain("Ask an admin for the sales role.");
});

it("says a locked number in one plain sentence, with the fix for an admin alone", () => {
  const locked = new ApiError(
    403,
    "policy_tags.lineage_untagged",
    "orders.email may hold pii from raw.orders.email.",
    undefined,
    undefined,
    {
      field: "orders.email",
      value: "pii",
      rule: "A column carries the tags above it.",
      suggestion: "mb tags apply pii raw.orders.email --downstream",
    },
  );
  const read = (may_admin?: boolean) => {
    const client = new QueryClient();
    if (may_admin !== undefined)
      client.setQueryData(accountQueryReference.queryKey, {
        may_admin,
      } as never);
    const body = show(
      <QueryClientProvider client={client}>
        <RefusalState error={locked} />
      </QueryClientProvider>,
    );
    const found = {
      text: body.textContent,
      details: body.querySelector("details"),
      alert: body.querySelector("[role=alert]"),
    };
    document.body.replaceChildren();
    return found;
  };
  const sentence =
    "Locked until your data team confirms who may see this data.";
  for (const reader of [read(), read(false)]) {
    expect(reader.text).toBe(sentence);
    expect(reader.alert).toBeNull();
  }
  const admin = read(true);
  expect(admin.text).toContain(sentence);
  expect(admin.details?.open).toBe(false);
  expect(admin.details?.textContent).toContain("mb tags apply pii");
});

it("shows the demo retry window and retries the current search in place", () => {
  let retries = 0;
  const body = show(
    <ErrorState
      error={new ApiError(429, "demo_rate_limited", "Busy", undefined, 12)}
      retry={() => {
        retries++;
      }}
    />,
  );
  expect(body.querySelector("h2")?.textContent).toBe("Demo temporarily busy");
  expect(body.querySelector("[role=alert]")?.textContent).toContain(
    "Try again in 12 seconds.",
  );
  body.querySelector("button")?.click();
  expect(retries).toBe(1);
});

it("tells a demo visitor how long to wait instead of a code or a sign-in", () => {
  const body = show(
    <Refused
      error={
        new ApiError(
          429,
          "demo_busy",
          "The public demo is busy. Retry shortly.",
          undefined,
          2,
          {
            field: "anonymous_requests",
            value: 21,
            rule: "At most 20 requests wait.",
            suggestion:
              "Wait 2 seconds; a signed-in caller from a clean address is outside demo limits.",
          },
        )
      }
    />,
  );
  const alert = body.querySelector("[role=alert]");
  expect(alert?.textContent).toBe(
    "The demo is temporarily busy.Try again in 2 seconds.",
  );
  expect(alert?.querySelector("code")).toBeNull();
});

it("treats the demo's disk guard as a wait, not a fault", () => {
  const body = show(
    <ErrorState
      error={
        new ApiError(
          503,
          "demo_disk_low",
          "The public demo is busy. Retry shortly.",
          undefined,
          2,
        )
      }
    />,
  );
  expect(body.querySelector("h2")?.textContent).toBe("Demo temporarily busy");
  expect(body.querySelector("[role=alert]")?.textContent).toContain(
    "Try again in 2 seconds.",
  );
  expect(body.querySelector("code")).toBeNull();
});
