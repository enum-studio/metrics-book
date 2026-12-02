import { once } from "node:events";
import {
  QUERY_SEND_GRACE_MS,
  QUERY_MINIMUM_SEND_BYTES_PER_SECOND,
} from "../services/query.js";
import { ServerResponse } from "node:http";
import { Http2ServerResponse } from "node:http2";
// Bound queued credit in socket.bytesWritten without copying the serialized body.
export function bufferedQueryResponse(
  body: Buffer,
  headers: Headers | Record<string, string>,
): Response {
  function* chunks() {
    for (let offset = 0; offset < body.byteLength; offset += 64 * 1024)
      yield body.subarray(offset, offset + 64 * 1024);
  }
  const response = new Response(ReadableStream.from(chunks()), { headers });
  response.headers.set("content-length", String(body.byteLength));
  return response;
}
export type QueryResponseOptions = {
  graceMs?: number;
  minimumBytesPerSecond?: number;
  shouldLimitSend?: () => boolean;
  now?: () => number;
};
export async function withQueryResponse(
  bindings: unknown,
  signal: AbortSignal,
  work: (
    responseSignal?: AbortSignal,
    waitForWrite?: () => Promise<void>,
  ) => Promise<Response>,
  {
    graceMs = QUERY_SEND_GRACE_MS,
    minimumBytesPerSecond = QUERY_MINIMUM_SEND_BYTES_PER_SECOND,
    shouldLimitSend = () => true,
    now = () => performance.now(),
  }: QueryResponseOptions = {},
): Promise<Response> {
  const outgoing =
    typeof bindings === "object" &&
    bindings !== null &&
    "outgoing" in bindings &&
    (bindings.outgoing instanceof ServerResponse ||
      bindings.outgoing instanceof Http2ServerResponse)
      ? bindings.outgoing
      : undefined;
  if (outgoing === undefined) return work();
  const controller = new AbortController();
  const headersStarted = Promise.withResolvers<undefined>();
  const waitForWrite = async () => {
    await headersStarted.promise;
    const { signal } = controller;
    signal.throwIfAborted();
    if (outgoing.writableNeedDrain) await once(outgoing, "drain", { signal });
    signal.throwIfAborted();
  };
  const writeHead = outgoing.writeHead.bind(outgoing);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finish = () => {
    clearInterval(timer);
    outgoing.writeHead = writeHead;
    outgoing.removeListener("finish", finish);
    outgoing.removeListener("close", finish);
    signal.removeEventListener("abort", finish);
    controller.abort();
    headersStarted.resolve(undefined);
  };
  const start = () => {
    headersStarted.resolve(undefined);
    if (!shouldLimitSend()) return;
    if (timer) return;
    const started = now();
    const socket = outgoing.socket;
    const initial = socket?.bytesWritten ?? 0;
    timer = setInterval(
      () => {
        const elapsed = now() - started;
        const sent = (socket?.bytesWritten ?? 0) - initial;
        if (
          elapsed >= graceMs &&
          sent < (minimumBytesPerSecond * elapsed) / 1000
        ) {
          outgoing.destroy();
          finish();
        }
      },
      Math.min(graceMs, 1000),
    ).unref();
  };
  outgoing.writeHead = new Proxy(writeHead, {
    apply(target, receiver, args) {
      Reflect.apply(target, receiver, args);
      start();
      return outgoing;
    },
  });
  outgoing.once("finish", finish);
  outgoing.once("close", finish);
  signal.addEventListener("abort", finish, { once: true });
  if (signal.aborted || outgoing.destroyed || outgoing.writableFinished)
    finish();
  else if (outgoing.headersSent) start();
  try {
    return await work(controller.signal, waitForWrite);
  } catch (error) {
    const aborted = signal.aborted || controller.signal.aborted;
    finish();
    if (aborted && error instanceof Error && error.name === "AbortError")
      return new Response(null, { status: 499 });
    throw error;
  }
}
