import type { Page, Request } from "@playwright/test";

/** What Chromium fails a request with when the host's addresses change. */
export const NETWORK_CHANGED = "net::ERR_NETWORK_CHANGED";
const ATTEMPTS = 5;

/**
 * Runs `load`, which opens a page and waits until it is ready, again when
 * Chromium aborts one of the page's requests with ERR_NETWORK_CHANGED.
 *
 * Chromium on Linux aborts pending requests, even to 127.0.0.1, whenever an
 * address appears on or leaves any interface in its network namespace. Docker
 * adds and removes one each time a container on that machine starts or
 * stops, so a test machine running other stacks does it all the time. A module that fails that way never runs, and a query that
 * fails that way shows "The server could not be reached". The site's page
 * tests load again for the same reason (apps/site/src/pages/conftest.py).
 *
 * Only that abort starts the load again, at once, up to five times; any
 * other failure is raised as it is, and the last attempt names each aborted
 * URL. Call it for the load alone, never around what the test proves.
 */
export async function loadDespiteNetworkChanges<T>(
  page: Page,
  load: () => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    const aborted: string[] = [];
    let changed = () => {};
    const change = new Promise<void>((resolve) => {
      changed = resolve;
    });
    // Only this attempt's requests count: one change aborts many at once, and
    // the failures of an abandoned attempt arrive while the next one loads.
    const sent = new Set<Request>();
    const opened = (request: Request) => {
      sent.add(request);
    };
    const record = (request: Request) => {
      if (
        !sent.has(request) ||
        request.failure()?.errorText !== NETWORK_CHANGED
      )
        return;
      aborted.push(request.url());
      changed();
    };
    page.on("request", opened);
    page.on("requestfailed", record);
    const loading = load();
    try {
      const outcome = await Promise.race([
        loading.then((value) => ({ value })),
        change.then(() => undefined),
      ]);
      if (outcome !== undefined) return outcome.value;
    } catch (error) {
      if (aborted.length === 0) throw error;
    } finally {
      page.off("request", opened);
      page.off("requestfailed", record);
    }
    // An abandoned load ends at its own timeout; the race handles its outcome.
    if (attempt === ATTEMPTS)
      throw new Error(
        `Every load had a request aborted by a network change: ${aborted.join(", ")}`,
      );
  }
}
