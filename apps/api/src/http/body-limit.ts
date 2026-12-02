import type { MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";

function tooLarge(maxBytes: number): HTTPException {
  return new HTTPException(413, {
    res: Response.json(
      {
        error: "body_too_large",
        message: `A request body can be at most ${String(maxBytes)} bytes.`,
      },
      {
        status: 413,
        // Tells a client that is still sending to stop.
        headers: { connection: "close", "cache-control": "no-store" },
      },
    ),
  });
}

/**
 * Reads the body as it arrives and gives up on the byte after `maxBytes`, so
 * a client cannot make the api hold more than that. What is counted is what
 * arrives: a Content-Length that understates the body, or none at all
 * (chunked), is no way past it. A Content-Length over the limit is refused
 * before a byte is read.
 *
 * What a route then reads is the bytes already in hand, under a
 * Content-Length that is true. The refusal is thrown before any route runs,
 * so Better Auth never meets a body it could turn into some other error.
 */
export function bodyLimit(maxBytes: number): MiddlewareHandler {
  return async (c, next) => {
    const { body } = c.req.raw;
    if (body === null) return next();
    if (Number(c.req.header("content-length")) > maxBytes) {
      await body.cancel();
      throw tooLarge(maxBytes);
    }
    const reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>> =
      body.getReader();
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw tooLarge(maxBytes);
      }
      chunks.push(value);
    }
    const headers = new Headers(c.req.raw.headers);
    headers.delete("transfer-encoding");
    headers.set("content-length", String(size));
    c.req.raw = new Request(c.req.raw, { headers, body: new Blob(chunks) });
    return next();
  };
}
