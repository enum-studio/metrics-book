import { ServerResponse } from "node:http";
import { Http2ServerResponse } from "node:http2";
import { REPORT_PREVIEW_MAX_BYTES } from "../db/schema.js";
import { ServiceError } from "../services/query.js";

// An eighth of the api's 512 MiB limit leaves room for other requests.
export const PREVIEW_RETAINED_BYTES = 64 * 1024 * 1024;
const PREVIEW_RESPONSE_DEADLINE_MS = 10_000;
let retainedBytes = 0;

/** Bound retained PNGs until the socket finishes, closes or aborts. MCP has no such deadline. */
export async function withPreviewResponse(
  bindings: unknown,
  signal: AbortSignal,
  work: () => Promise<{ response: Response; bytes: number }>,
  deadlineMs = PREVIEW_RESPONSE_DEADLINE_MS,
): Promise<Response> {
  const outgoing =
    typeof bindings === "object" &&
    bindings !== null &&
    "outgoing" in bindings &&
    (bindings.outgoing instanceof ServerResponse ||
      bindings.outgoing instanceof Http2ServerResponse)
      ? bindings.outgoing
      : undefined;
  if (outgoing === undefined) return (await work()).response;
  if (retainedBytes + REPORT_PREVIEW_MAX_BYTES > PREVIEW_RETAINED_BYTES)
    throw new ServiceError(
      503,
      "unavailable",
      "Preview responses are busy. Retry in a few seconds.",
      5,
    );
  let reservedBytes = REPORT_PREVIEW_MAX_BYTES;
  retainedBytes += reservedBytes;
  let released = false;
  const state = { ended: false };
  let settled = false;
  const finish = () => {
    state.ended = true;
    clearTimeout(timer);
    outgoing.removeListener("finish", finish);
    outgoing.removeListener("close", finish);
    signal.removeEventListener("abort", abort);
    // A disconnect cannot free a reservation while its database work still retains a PNG.
    if (!settled || released) return;
    released = true;
    retainedBytes -= reservedBytes;
  };
  const abort = () => {
    outgoing.destroy();
    finish();
  };
  const timer = setTimeout(() => {
    outgoing.destroy();
  }, deadlineMs).unref();
  outgoing.once("finish", finish);
  outgoing.once("close", finish);
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  else if (outgoing.destroyed || outgoing.writableFinished) finish();
  try {
    const { response, bytes } = await work();
    if (state.ended || signal.aborted || outgoing.destroyed) {
      await response.body?.cancel();
      settled = true;
      finish();
      return new Response(null, { status: 499 });
    }
    const actualBytes = response.ok ? bytes : 0;
    retainedBytes -= reservedBytes - actualBytes;
    reservedBytes = actualBytes;
    settled = true;
    return response;
  } catch (error) {
    settled = true;
    finish();
    throw error;
  }
}
