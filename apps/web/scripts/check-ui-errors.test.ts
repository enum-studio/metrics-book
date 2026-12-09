import { expect, it } from "vitest";
import {
  handledPreview,
  isPageDeclaration,
  queryLimitWaitMs,
} from "./check-ui-errors";

const site = "https://metrics.example.test/catalog/reports";
const preview =
  "https://metrics.example.test/api/v1/reports/executive%2Fflash.html/preview?theme=dark";
it("accepts only a library preview that is missing or busy", () => {
  for (const status of [404, 503])
    expect(handledPreview("/catalog/reports", preview, status, site)).toBe(
      true,
    );
  for (const status of [400, 401, 403, 500, 501, 502, 504, 599])
    expect(handledPreview("/catalog/reports", preview, status, site)).toBe(
      false,
    );
  for (const path of [
    "/api/v1/reports",
    "/api/v1/reports/executive/flash.html",
    "/api/v1/query",
    "/assets/app.js",
  ])
    expect(
      handledPreview(
        "/catalog/reports",
        `https://metrics.example.test${path}`,
        503,
        site,
      ),
    ).toBe(false);
  for (const route of ["/catalog", "/reports/$"])
    expect(handledPreview(route, preview, 503, site)).toBe(false);
});

it("does not excuse a remote 503 with the same path as a preview", () => {
  expect(
    handledPreview(
      "/catalog/reports",
      "https://evil.test/api/v1/reports/a.html/preview",
      503,
      "https://metrics.example.test/catalog/reports",
    ),
  ).toBe(false);
});

it("waits out a query limit using Retry-After or the one-minute window", () => {
  expect(queryLimitWaitMs(["POST /api/v1/query answered 429"], 0)).toBe(60_000);
  expect(
    queryLimitWaitMs(["POST /api/v1/query answered 429 (Retry-After: 12)"], 0),
  ).toBe(12_000);
  expect(
    queryLimitWaitMs(
      [
        "POST /api/v1/query answered 429 (Retry-After: Thu, 01 Jan 1970 00:00:12 GMT)",
      ],
      0,
    ),
  ).toBe(12_000);
  expect(queryLimitWaitMs(["POST /api/v1/query answered 500"], 0)).toBe(
    undefined,
  );
});

it("takes only the GET page declaration, not the streamed read or an export", () => {
  const base = "/api/v1/pages/operations/orders";
  expect(isPageDeclaration("GET", base)).toBe(true);
  expect(isPageDeclaration("GET", "/api/v1/pages/guides/reading-a-name")).toBe(
    true,
  );
  expect(isPageDeclaration("POST", `${base}/read`)).toBe(false);
  expect(isPageDeclaration("GET", `${base}/read`)).toBe(false);
  expect(isPageDeclaration("GET", `${base}/export`)).toBe(false);
  expect(isPageDeclaration("GET", "/api/v1/shell")).toBe(false);
});
