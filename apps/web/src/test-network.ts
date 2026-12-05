import type { Page, Request } from "@playwright/test";

/** What Chromium fails a request with when the host's addresses change. */
export const NETWORK_CHANGED = "net::ERR_NETWORK_CHANGED";
const ATTEMPTS = 5;
/** How long a failed load waits for its aborted request to be reported. */
const LATE_FAILURE_MS = 1000;

/**
 * Opens a page and runs `load` on it, which navigates and waits until the
 * page is ready, on a fresh page again when Chromium aborts one of the
 * load's requests with ERR_NETWORK_CHANGED. Returns the page that loaded.
 *
 * Chromium on Linux aborts pending requests, even to 127.0.0.1, whenever an
 * address appears on or leaves any interface in its network namespace. Docker
 * adds and removes one each time a container on that machine starts or
 * stops, so a test machine running other stacks does it all the time. A
 * module that fails that way never runs, a document that fails that way
 * becomes Chromium's error page, and a query that fails that way shows "The
 * server could not be reached". The site's page tests load again for the
 * same reason (apps/site/src/pages/conftest.py).
 *
 * Only that abort starts the load again, at once, up to five times. The
 * abandoned page is closed, so nothing it did carries over to the next one.
 * Any other failure is raised as it is, and the last attempt names each
 * aborted URL. Call it for the load alone, never around what the test proves.
 */
export async function loadDespiteNetworkChanges<T>(
  open: () => Promise<Page>,
  load: (page: Page) => Promise<T>,
): Promise<{ page: Page; value: T }> {
  for (let attempt = 1; ; attempt += 1) {
    const page = await open();
    const aborted: string[] = [];
    // Only this page's own requests count: one change aborts many at once.
    const sent = new Set<Request>();
    const changed = (request: Request) =>
      sent.has(request) && request.failure()?.errorText === NETWORK_CHANGED;
    page.on("request", (request) => sent.add(request));
    page.on("requestfailed", (request) => {
      if (changed(request)) aborted.push(request.url());
    });
    const change = page.waitForEvent("requestfailed", {
      predicate: changed,
      timeout: 0,
    });
    const loading = load(page);
    let failure: unknown;
    try {
      const outcome = await Promise.race([
        loading.then((value) => ({ value })),
        change.then(() => undefined),
      ]);
      if (outcome !== undefined) return { page, value: outcome.value };
    } catch (error) {
      failure = error;
      // Playwright can report the aborted request after the load it broke.
      if (aborted.length === 0)
        await page
          .waitForEvent("requestfailed", {
            predicate: changed,
            timeout: LATE_FAILURE_MS,
          })
          .catch(() => {
            throw error;
          });
    }
    // A load error dropped for a retry stays in the output and in the cause.
    if (failure !== undefined)
      console.warn(
        `Load ${String(attempt)} failed beside a network change`,
        failure,
      );
    // Closing the page ends the abandoned load; the race handles its outcome.
    await page.close();
    if (attempt === ATTEMPTS)
      throw new Error(
        `Every load had a request aborted by a network change: ${aborted.join(", ")}`,
        { cause: failure },
      );
  }
}
