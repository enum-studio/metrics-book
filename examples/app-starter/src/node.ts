import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { ReadableStream } from "node:stream/web";

/**
 * The longest body a request may send, in bytes. A longer one is refused with
 * 413 before the app sees it. Raise it, and requestMs, for an app that takes files.
 */
export const MAX_BODY_BYTES = 1024 * 1024;

/** Runs an app, a function from a Request to its Response, in Node's own server. */
export function nodeListener(
  app: (request: Request) => Promise<Response>,
  origin: string,
  maxBodyBytes = MAX_BODY_BYTES,
) {
  const tooLarge = () =>
    Response.json(
      {
        error: "too_large",
        message: `A request here is ${String(maxBodyBytes)} bytes at most.`,
      },
      { status: 413 },
    );
  const answer = async (incoming: IncomingMessage) => {
    const method = incoming.method ?? "GET";
    const headers = new Headers();
    for (const [name, value] of Object.entries(incoming.headers))
      if (value !== undefined) headers.set(name, String(value));
    const url = new URL(incoming.url ?? "/", origin);
    // A web Request of these two has no body.
    if (method === "GET" || method === "HEAD")
      return app(new Request(url, { method, headers }));
    if (Number(incoming.headers["content-length"] ?? 0) > maxBodyBytes)
      return tooLarge();
    // Read when the app asks for it, and not before: a stranger the app turns
    // away with the headers alone has made this server keep nothing.
    let size = 0;
    async function* body() {
      // Left open at an end, so that the refusal can still be sent.
      for await (const part of incoming.iterator({ destroyOnReturn: false })) {
        size += (part as Buffer).length;
        if (size > maxBodyBytes) throw new Error("The body is too long");
        yield part as Uint8Array;
      }
    }
    const answered = await app(
      new Request(url, {
        method,
        headers,
        body: ReadableStream.from(body()),
        duplex: "half",
      } as RequestInit),
    ).catch((error: unknown) => {
      if (size <= maxBodyBytes) throw error;
      return tooLarge();
    });
    return size > maxBodyBytes ? tooLarge() : answered;
  };
  return (incoming: IncomingMessage, outgoing: ServerResponse) => {
    void (async () => {
      const answered = await answer(incoming);
      const body = Buffer.from(await answered.arrayBuffer());
      outgoing.writeHead(answered.status, Object.fromEntries(answered.headers));
      outgoing.end(body);
    })()
      .catch(() => {
        // A request that is no request: an address or a method nobody can read.
        outgoing.writeHead(400).end();
      })
      // What nobody read is thrown away as it comes, for as long as a sender may
      // take: one that is still sending hears the answer.
      .finally(() => incoming.resume());
  };
}

/** What one server takes at a time, and for how long it waits for a slow sender. */
export type Limits = {
  bodyBytes: number;
  connections: number;
  headersMs: number;
  /** For the headers and the body together. */
  requestMs: number;
};
const LIMITS: Limits = {
  bodyBytes: MAX_BODY_BYTES,
  connections: 200,
  headersMs: 10_000,
  requestMs: 20_000,
};

/** Serves an app at PORT, on this machine alone until HOST says otherwise. */
export function serve(
  app: (request: Request) => Promise<Response>,
  { origin, stack }: { origin: string; stack: string },
  limits = LIMITS,
) {
  const port = Number(process.env.PORT ?? 5174);
  // Such as 0.0.0.0 in a container.
  const host = process.env.HOST ?? "127.0.0.1";
  const server = createServer(
    {
      requestTimeout: limits.requestMs,
      headersTimeout: limits.headersMs,
      // Node looks for slow senders this often, and each 30 seconds by itself.
      connectionsCheckingInterval: 1000,
    },
    nodeListener(app, origin, limits.bodyBytes),
  );
  server.maxConnections = limits.connections;
  server.listen(port, host, () => {
    console.log(`${origin} for ${stack}, on ${host}:${String(port)}`);
  });
}
