import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * The longest body a request may send, in bytes. A longer one is refused with
 * 413 before the app sees it. Raise it for an app that takes files.
 */
export const MAX_BODY_BYTES = 1024 * 1024;

/** The whole body, or nothing when it is longer than the limit. */
async function bodyOf(incoming: IncomingMessage) {
  const parts: Buffer[] = [];
  let size = 0;
  // Left open at a return, so that the refusal can still be sent.
  for await (const part of incoming.iterator({ destroyOnReturn: false })) {
    size += (part as Buffer).length;
    if (size > MAX_BODY_BYTES) return undefined;
    parts.push(part as Buffer);
  }
  return Buffer.concat(parts);
}

/** Runs an app, a function from a Request to its Response, in Node's own server. */
export function nodeListener(
  app: (request: Request) => Promise<Response>,
  origin: string,
) {
  const answer = async (incoming: IncomingMessage) => {
    const method = incoming.method ?? "GET";
    const headers = new Headers();
    for (const [name, value] of Object.entries(incoming.headers))
      if (value !== undefined) headers.set(name, String(value));
    const url = new URL(incoming.url ?? "/", origin);
    // A web Request of these two has no body.
    if (method === "GET" || method === "HEAD")
      return app(new Request(url, { method, headers }));
    const body = await bodyOf(incoming);
    if (body === undefined)
      return Response.json(
        {
          error: "too_large",
          message: `A request here is ${String(MAX_BODY_BYTES)} bytes at most.`,
        },
        { status: 413, headers: { Connection: "close" } },
      );
    return app(new Request(url, { method, headers, body }));
  };
  return (incoming: IncomingMessage, outgoing: ServerResponse) => {
    void (async () => {
      const answered = await answer(incoming);
      const body = Buffer.from(await answered.arrayBuffer());
      outgoing.writeHead(answered.status, Object.fromEntries(answered.headers));
      outgoing.end(body);
    })().catch(() => {
      // A request that is no request: an address or a method nobody can read.
      outgoing.writeHead(400).end();
    });
  };
}
