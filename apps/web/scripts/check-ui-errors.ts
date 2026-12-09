import type { Page } from "@playwright/test";
import { excused } from "./spec-routes.ts";

/** Observe exactly the browser and HTTP failures check:ui reports. */
export function watchFailures(
  page: Page,
  route: string,
  name: string,
  failures: string[],
) {
  let excusedFailures = 0;
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    // Chromium logs a failed load at the request's own address, with its status.
    const status =
      /^Failed to load resource: the server responded with a status of (\d{3})(?: \([^)]*\))?$/.exec(
        message.text(),
      )?.[1];
    const source = message.location().url;
    if (
      status === undefined ||
      source === "" ||
      !(
        excused(route, source, Number(status)) ||
        (message.location().lineNumber === 0 &&
          message.location().columnNumber === 0 &&
          handledPreview(route, source, Number(status), page.url()))
      )
    )
      failures.push(`${name}: ${message.text()}`);
  });
  page.on("pageerror", (error) => failures.push(`${name}: ${error.message}`));
  page.on("response", (response) => {
    if (response.status() < 400) return;
    if (excused(route, response.url(), response.status())) excusedFailures += 1;
    else if (!(
      response.request().method() === "GET" &&
      handledPreview(route, response.url(), response.status(), page.url())
    )) {
      const retryAfter = response.headers()["retry-after"];
      failures.push(
        `${name}: ${response.request().method()} ${new URL(response.url()).pathname} answered ${String(response.status())}${retryAfter === undefined ? "" : ` (Retry-After: ${retryAfter})`}`,
      );
    }
  });
  page.on("requestfailed", (request) =>
    failures.push(
      `${name}: ${request.method()} ${new URL(request.url()).pathname} failed: ${String(request.failure()?.errorText)}`,
    ),
  );
  return () => excusedFailures;
}

/**
 * The reports library keeps a placeholder for a preview this Git SHA has not
 * rendered (404), as on the check:ui stack, or one that exhausts its byte
 * budget after its one retry (503).
 */
export function handledPreview(
  route: string,
  url: string,
  status: number,
  pageUrl: string,
): boolean {
  return (
    route === "/catalog/reports" &&
    (status === 404 || status === 503) &&
    new URL(url).origin === new URL(pageUrl).origin &&
    /^\/api\/v1\/reports\/.+\.html\/preview$/.test(new URL(url).pathname)
  );
}

/** Return the longest wait required by any query limit failure. */
export function queryLimitWaitMs(
  failures: readonly string[],
  now: number,
): number | undefined {
  const limited = failures.filter((failure) =>
    /answered 429(?: \(Retry-After: .+\))?$/.test(failure),
  );
  if (limited.length === 0) return undefined;

  return Math.max(
    ...limited.map((failure) => {
      const retryAfter = / \(Retry-After: (.+)\)$/.exec(failure)?.[1];
      if (retryAfter === undefined) return 60_000;
      const seconds = Number(retryAfter);
      if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1_000;
      const retryAt = Date.parse(retryAfter);
      return Number.isNaN(retryAt) ? 60_000 : Math.max(0, retryAt - now);
    }),
  );
}

/**
 * The page declaration is `GET /api/v1/pages/<path>`, where the path arrives
 * as one segment with its `/` encoded as `%2F`. A deeper route, such as the
 * `.../preview` image, is not a JSON declaration.
 */
export function isPageDeclaration(method: string, path: string): boolean {
  return method === "GET" && /^\/api\/v1\/pages\/[^/]+$/.test(path);
}
