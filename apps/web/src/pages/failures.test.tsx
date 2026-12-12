import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, useState, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { accountQueryReference } from "../api/account-reference";
import { ApiError } from "../api/client";
import { BlockFailure } from "./blocks/state";
import { PageFailureNotices, readerNotice } from "./failures";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
});

const LINEAGE = new ApiError(
  503,
  "unavailable",
  "The served generation's policy tag lineage record does not list fct_orders.amount, so the api cannot tell which policy tags it declares.",
);

function show(element: ReactElement, admin = false) {
  const client = new QueryClient();
  client.setQueryData(accountQueryReference.queryKey, {
    email: "reader@acme.test",
    id: "1",
    kind: "person",
    may_admin: admin,
    access_version: "v1",
    name: "Reader",
    theme: "system",
  });
  act(() => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    root.render(
      <QueryClientProvider client={client}>{element}</QueryClientProvider>,
    );
  });
}
const notices = () => [...document.querySelectorAll("[data-page-failure]")];

it("says the same failure once for the page, in the reader's words, and keeps each block's place quietly", () => {
  show(
    <PageFailureNotices>
      <BlockFailure error={LINEAGE} />
      <BlockFailure error={LINEAGE} />
      <BlockFailure
        error={new ApiError(503, "unavailable", "Another internal sentence")}
      />
    </PageFailureNotices>,
  );
  expect(notices()).toHaveLength(1);
  const text = notices()[0]?.textContent ?? "";
  expect(text).toContain("These numbers can't be shown right now.");
  expect(text).not.toContain("policy tag");
  expect(text).not.toContain("unavailable");
  expect(text).not.toContain("Something went wrong");
  expect(document.querySelector("[data-failure-details]")).toBeNull();
  expect(document.querySelectorAll("[data-block-unavailable]")).toHaveLength(3);
  expect(document.body.textContent).not.toContain("Reload the page");
});

it("shows an admin the api's sentence and code behind Details, with how many places", () => {
  show(
    <PageFailureNotices>
      <BlockFailure error={LINEAGE} />
      <BlockFailure error={LINEAGE} />
    </PageFailureNotices>,
    true,
  );
  const details = document.querySelector("[data-failure-details]");
  expect(details?.querySelector("summary")?.textContent).toBe("Details");
  expect(details?.querySelector("code")?.textContent).toBe("unavailable");
  expect(details?.textContent).toContain("policy tag lineage record");
  expect(details?.textContent).toContain("2 places on this page");
});

it("gives a different kind of failure its own notice", () => {
  show(
    <PageFailureNotices>
      <BlockFailure error={LINEAGE} />
      <BlockFailure error={new Error("boom")} />
    </PageFailureNotices>,
  );
  expect(
    notices().map((notice) => notice.querySelector("strong")?.textContent),
  ).toEqual([
    "These numbers can't be shown right now.",
    "Part of this page couldn't be drawn.",
  ]);
});

it("leaves a refusal with its block, since it names what this reader may not see", () => {
  show(
    <PageFailureNotices>
      <BlockFailure
        error={new ApiError(403, "forbidden", "You may not read this metric.")}
      />
    </PageFailureNotices>,
  );
  expect(notices()).toHaveLength(0);
  expect(document.querySelector("[data-refusal]")?.textContent).toContain(
    "You may not read this metric.",
  );
});

it("takes the notice away when the failing block draws again", () => {
  let recover: () => void = () => undefined;
  function Block() {
    const [failed, setFailed] = useState(true);
    recover = () => {
      setFailed(false);
    };
    return failed ? <BlockFailure error={LINEAGE} /> : <p>Drawn</p>;
  }
  show(
    <PageFailureNotices>
      <Block />
    </PageFailureNotices>,
  );
  expect(notices()).toHaveLength(1);
  act(() => {
    recover();
  });
  expect(notices()).toHaveLength(0);
});

it("says what went wrong in the block itself outside a page", () => {
  show(<BlockFailure error={LINEAGE} />);
  expect(document.querySelector("[role=alert]")?.textContent).toContain(
    "policy tag lineage record",
  );
});

it("tells a reader what to do for each kind of failure", () => {
  expect(
    readerNotice(new ApiError(0, "unreachable", "No answer")).text,
  ).toContain("Check your connection");
  expect(
    readerNotice(new ApiError(400, "metric_values.not_offered", "No")).title,
  ).toBe("Part of this page can't be shown");
  expect(
    readerNotice(new ApiError(429, "demo_busy", "Busy", undefined, 3)),
  ).toEqual({
    title: "Demo temporarily busy",
    text: "Try again in 3 seconds.",
  });
});
