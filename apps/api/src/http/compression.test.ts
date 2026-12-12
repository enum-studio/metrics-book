import { Hono } from "hono";
import { brotliDecompressSync, constants, gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  chosenCoding,
  COMPRESS_MIN_BYTES,
  compression,
} from "./compression.js";

// A JSON answer well past the threshold, and one well under it.
const LARGE = { rows: Array.from({ length: 200 }, (_, at) => ({ at })) };
const SMALL = { ok: true };

function app() {
  const routes = new Hono();
  routes.use(compression());
  routes.get("/large", (c) => c.json(LARGE));
  // An answer built in memory declares its length, as a buffered one does.
  routes.get("/small", (c) => {
    const text = JSON.stringify(SMALL);
    return c.body(text, 200, {
      "content-type": "application/json",
      "content-length": String(text.length),
    });
  });
  routes.get("/csv", (c) =>
    c.body("a,b\n".repeat(600), 200, { "content-type": "text/csv" }),
  );
  routes.get("/png", (c) =>
    c.body(new Uint8Array(4096), 200, { "content-type": "image/png" }),
  );
  routes.get("/built", (c) =>
    c.body(new Uint8Array(4096), 200, {
      "content-type": "text/javascript",
      "content-encoding": "br",
    }),
  );
  routes.get("/kept", (c) =>
    c.json(LARGE, 200, { "cache-control": "no-transform" }),
  );
  routes.get("/empty", (c) => c.body(null, 204));
  routes.get("/refused", (c) => c.json(LARGE, 503));
  return routes;
}

const ask = (path: string, accept?: string, method = "GET") =>
  app().request(path, {
    method,
    headers: accept === undefined ? {} : { "accept-encoding": accept },
  });

describe("chosenCoding", () => {
  it.each([
    ["br, gzip", "br"],
    ["gzip, deflate", "gzip"],
    ["x-gzip", "gzip"],
    ["br;q=0, gzip", "gzip"],
    ["gzip;q=0.000", null],
    ["identity", null],
    [undefined, null],
  ] as const)("chooses for %s: %s", (accept, coding) => {
    expect(chosenCoding(accept)).toBe(coding);
  });
});

describe("compression", () => {
  it("compresses a large JSON answer in the coding the client prefers", async () => {
    for (const [accept, decode] of [
      ["gzip, deflate, br", brotliDecompressSync],
      ["gzip", gunzipSync],
    ] as const) {
      const response = await ask("/large", accept);
      expect(response.headers.get("content-encoding")).toBe(
        accept === "gzip" ? "gzip" : "br",
      );
      expect(response.headers.get("content-length")).toBeNull();
      expect(response.headers.get("vary")).toBe("Accept-Encoding");
      const wire = new Uint8Array(await response.arrayBuffer());
      const plain = JSON.stringify(LARGE);
      expect(wire.byteLength).toBeLessThan(plain.length / 4);
      expect(decode(wire).toString()).toBe(plain);
    }
  });

  it("sends an answer under the threshold as it is, with its length", async () => {
    const response = await ask("/small", "br, gzip");
    expect(response.headers.get("content-encoding")).toBeNull();
    expect(response.headers.get("content-length")).toBe(
      String(JSON.stringify(SMALL).length),
    );
    expect(response.headers.get("vary")).toBe("Accept-Encoding");
    expect(await response.json()).toEqual(SMALL);
    expect(JSON.stringify(SMALL).length).toBeLessThan(COMPRESS_MIN_BYTES);
  });

  it("compresses CSV, and never a binary, built or no-transform answer", async () => {
    expect((await ask("/csv", "br")).headers.get("content-encoding")).toBe(
      "br",
    );
    for (const path of ["/png", "/kept"]) {
      const response = await ask(path, "br, gzip");
      expect(response.headers.get("content-encoding")).toBeNull();
    }
    const built = await ask("/built", "gzip");
    expect(built.headers.get("content-encoding")).toBe("br");
    expect(new Uint8Array(await built.arrayBuffer()).byteLength).toBe(4096);
  });

  it("leaves a client that accepts no coding, a HEAD, a refusal and an empty answer alone", async () => {
    for (const accept of [undefined, "identity", "br;q=0, gzip;q=0"]) {
      const response = await ask("/large", accept);
      expect(response.headers.get("content-encoding")).toBeNull();
      expect(await response.json()).toEqual(LARGE);
    }
    expect(
      (await ask("/large", "br", "HEAD")).headers.get("content-encoding"),
    ).toBeNull();
    const refused = await ask("/refused", "br");
    expect(refused.status).toBe(503);
    expect(refused.headers.get("content-encoding")).toBeNull();
    expect(await refused.json()).toEqual(LARGE);
    const empty = await ask("/empty", "br");
    expect(empty.status).toBe(204);
    expect(empty.headers.get("content-encoding")).toBeNull();
  });

  it.each([
    ["a page read's NDJSON", "application/x-ndjson; charset=utf-8"],
    ["a screen's HTML", "text/html; charset=utf-8"],
  ])(
    "flushes each piece of %s through, so it arrives before the next is written",
    async (_, type) => {
      const source = new TransformStream<Uint8Array, Uint8Array>();
      const writer = source.writable.getWriter();
      const routes = new Hono();
      routes.use(compression());
      routes.post(
        "/read",
        () =>
          new Response(source.readable, {
            headers: { "content-type": type },
          }),
      );
      const response = await routes.request("/read", {
        method: "POST",
        headers: { "accept-encoding": "br" },
      });
      expect(response.headers.get("content-encoding")).toBe("br");
      const reader = (response.body as ReadableStream<Uint8Array>).getReader();
      const encoder = new TextEncoder();
      let wire = new Uint8Array(0);
      // What the bytes so far decode to, a stream not yet ended included.
      const decoded = () =>
        brotliDecompressSync(wire, {
          finishFlush: constants.BROTLI_OPERATION_FLUSH,
        }).toString();
      let expected = "";
      for (const line of ['{"block":"0.0"}\n', '{"done":true}\n']) {
        void writer.write(encoder.encode(line));
        expected += line;
        // Read until this line decodes; the stream stays open meanwhile.
        while (decoded() !== expected) {
          const { done, value } = await reader.read();
          if (done) throw new Error("The answer ended before its piece came.");
          const grown = new Uint8Array(wire.byteLength + value.byteLength);
          grown.set(wire);
          grown.set(value, wire.byteLength);
          wire = grown;
        }
      }
      // Closing the answer ends the compressed stream after its last bytes.
      await writer.close();
      let ended = await reader.read();
      while (!ended.done) ended = await reader.read();
      expect(decoded()).toBe(expected);
    },
  );

  it("never reads a body before the answer is sent, so a writer waiting for its headers is not stuck", async () => {
    // A query answer writes only once its headers are on the wire.
    const sent = Promise.withResolvers<undefined>();
    const routes = new Hono();
    routes.use(compression());
    routes.get(
      "/csv",
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              await sent.promise;
              controller.enqueue(new TextEncoder().encode("a,b\n1,2\n"));
              controller.close();
            },
          }),
          { headers: { "content-type": "text/csv" } },
        ),
    );
    const response = await routes.request("/csv", {
      headers: { "accept-encoding": "gzip" },
    });
    expect(response.headers.get("content-encoding")).toBe("gzip");
    sent.resolve(undefined);
    expect(
      gunzipSync(new Uint8Array(await response.arrayBuffer())).toString(),
    ).toBe("a,b\n1,2\n");
  });

  it("passes a client that leaves back to the answer's own stream", async () => {
    let cancelled = false;
    const routes = new Hono();
    routes.use(compression());
    routes.post(
      "/read",
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"a":1}\n'));
            },
            cancel() {
              cancelled = true;
            },
          }),
          { headers: { "content-type": "application/x-ndjson" } },
        ),
    );
    const response = await routes.request("/read", {
      method: "POST",
      headers: { "accept-encoding": "gzip" },
    });
    await (response.body as ReadableStream<Uint8Array>).cancel();
    await expect.poll(() => cancelled).toBe(true);
  });
});
