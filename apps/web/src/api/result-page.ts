import { api, ApiError, read } from "./client";

/** How often a page of a result still being published is asked for again. */
export const RESULT_PENDING_TRIES = 5;
/** The wait between tries when the api names no Retry-After. */
const RESULT_PENDING_WAIT_MS = 1000;

const pending = (error: unknown): error is ApiError =>
  error instanceof ApiError && error.kind === "result_pending";

/**
 * One page of a stored result. A page read's stored answer can arrive before
 * its result is published (decisions/semantic.md); its next page then waits
 * at the api and, past that wait, answers `result_pending` with a
 * Retry-After. That is asked again a few times, after the wait it names.
 */
export async function resultPage(
  id: string,
  cursor: string,
  pageSize: number,
  signal: AbortSignal,
) {
  for (let tries = 1; ; tries++) {
    try {
      return await read(
        api.GET("/api/v1/query-results/{id}", {
          signal,
          params: { path: { id }, query: { cursor, page_size: pageSize } },
        }),
      );
    } catch (error) {
      if (!pending(error) || tries >= RESULT_PENDING_TRIES) throw error;
      const wait =
        error.retryAfter === undefined
          ? RESULT_PENDING_WAIT_MS
          : error.retryAfter * 1000;
      await new Promise<void>((done) => {
        const timer = setTimeout(done, wait);
        signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            done();
          },
          { once: true },
        );
      });
      signal.throwIfAborted();
    }
  }
}
