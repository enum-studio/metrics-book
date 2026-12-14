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

/**
 * A response body written piece by piece as work lands, such as a page read's
 * lines. The send rule of a query answer applies to the time spent waiting for
 * the client to take what was written, not to the time spent waiting for the
 * work: after `graceMs` of waiting, the client must have taken
 * `minimumBytesPerSecond` for each second it kept a write waiting. A write past
 * that fails and aborts `signal`, so the work stops and the stream ends.
 *
 * A piece written while no other is on its way goes at once. Pieces written
 * while one is on its way wait and go on together as one chunk, so a page whose
 * lines land together costs one compression flush and one socket write for
 * them rather than one each. A piece's allowance counts every byte handed
 * over up to and including its own, since it waits behind all of them, and
 * time counts as waited once however many pieces wait at that moment. Once
 * the stream aborts, nothing still queued is written.
 */
export function streamedQueryResponse(
  headers: Record<string, string>,
  responseSignal: AbortSignal,
  {
    graceMs = QUERY_SEND_GRACE_MS,
    minimumBytesPerSecond = QUERY_MINIMUM_SEND_BYTES_PER_SECOND,
    now = () => performance.now(),
  }: Omit<QueryResponseOptions, "shouldLimitSend"> = {},
) {
  const stopped = new AbortController();
  const signal = AbortSignal.any([responseSignal, stopped.signal]);
  const stream = new TransformStream<Uint8Array, Uint8Array>();
  const writer = stream.writable.getWriter();
  const encoder = new TextEncoder();
  // Every byte handed to write, sent or still waiting, and the time spent
  // with at least one write waiting: up to `since` in `waited`, after it in
  // the writes now waiting.
  let handed = 0;
  let waited = 0;
  let waiting = 0;
  let since = 0;
  const waitedNow = () => waited + (waiting > 0 ? now() - since : 0);
  // The pieces waiting for the next chunk, that chunk once a piece asks for
  // it, and the chunk on its way, which the next one waits behind.
  let queued: Uint8Array[] = [];
  let next: Promise<void> | undefined;
  let onItsWay: Promise<unknown> = Promise.resolve();
  const carry = (chunk: Uint8Array): Promise<void> => {
    queued.push(chunk);
    next ??= (async () => {
      await onItsWay;
      const pieces = queued;
      queued = [];
      next = undefined;
      signal.throwIfAborted();
      const written = writer.write(
        pieces.length === 1 ? (pieces[0] as Uint8Array) : Buffer.concat(pieces),
      );
      onItsWay = written.catch(() => undefined);
      await written;
    })();
    return next;
  };
  return {
    response: new Response(stream.readable, { status: 200, headers }),
    /** Aborts when the client leaves or falls behind. */
    signal,
    async write(text: string) {
      signal.throwIfAborted();
      const chunk = encoder.encode(text);
      handed += chunk.byteLength;
      const allowance = graceMs + (handed * 1000) / minimumBytesPerSecond;
      const delay = Math.max(0, allowance - waitedNow());
      if (waiting++ === 0) since = now();
      const written = carry(chunk);
      written.catch(() => undefined);
      let timer: ReturnType<typeof setTimeout> | undefined;
      let aborted: (() => void) | undefined;
      try {
        await Promise.race([
          written,
          new Promise<never>((_, reject) => {
            // A write waiting when the stream aborts, behind a slower one
            // say, is refused then, not at its own deadline.
            aborted = () => {
              reject(signal.reason as Error);
            };
            signal.addEventListener("abort", aborted, { once: true });
            timer = setTimeout(() => {
              const error = new DOMException(
                "The client took the answer too slowly.",
                "AbortError",
              );
              stopped.abort(error);
              reject(error);
            }, delay);
          }),
        ]);
      } finally {
        clearTimeout(timer);
        if (aborted) signal.removeEventListener("abort", aborted);
        if (--waiting === 0) waited += now() - since;
      }
    },
    /** Ends the body after its last piece. */
    close() {
      writer.close().catch(() => undefined);
    },
    /** Ends the body with `error`, so the client sees it cut short. */
    abort(error: unknown) {
      stopped.abort(error);
      writer.abort(error).catch(() => undefined);
    },
  };
}
