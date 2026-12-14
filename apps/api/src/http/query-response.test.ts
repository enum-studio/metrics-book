import { describe, expect, it } from "vitest";
import { streamedQueryResponse } from "./query-response.js";

const decoder = new TextDecoder();

async function chunks(stream: ReturnType<typeof streamedQueryResponse>) {
  const body = stream.response.body;
  if (body === null) throw new Error("No body");
  const reader = body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  const read: string[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return read;
    read.push(decoder.decode(value));
  }
}

describe("a streamed query response", () => {
  it("carries the pieces written while one is on its way as one chunk, in order", async () => {
    const stream = streamedQueryResponse({}, new AbortController().signal);
    const taken = chunks(stream);
    const first = stream.write("a\n");
    const rest = ["b\n", "c\n", "d\n"].map((piece) => stream.write(piece));
    await Promise.all([first, ...rest]);
    await stream.write("e\n");
    stream.close();
    expect(await taken).toEqual(["a\nb\nc\nd\n", "e\n"]);
  });

  it("refuses every piece of a chunk the client does not take", async () => {
    const stream = streamedQueryResponse({}, new AbortController().signal, {
      graceMs: 20,
      minimumBytesPerSecond: 1000,
    });
    // Nobody reads the body, so the chunk waits past its allowance.
    const pieces = ["a\n", "b\n"].map((piece) => stream.write(piece));
    for (const piece of pieces)
      await expect(piece).rejects.toMatchObject({ name: "AbortError" });
    expect(stream.signal.aborted).toBe(true);
  });

  it("gives a piece time for the bytes queued ahead of it", async () => {
    const stream = streamedQueryResponse({}, new AbortController().signal, {
      graceMs: 50,
      minimumBytesPerSecond: 1000,
    });
    const reader = stream.response.body?.getReader();
    if (reader === undefined) throw new Error("No body");
    // The two go as one chunk of 301 bytes, which earns 351 ms. The small
    // piece waits for all of it, and a client taking it at 200 ms keeps
    // inside the rule.
    const big = stream.write(`${"x".repeat(299)}\n`);
    const small = stream.write("y\n");
    await new Promise((resolve) => setTimeout(resolve, 200));
    await reader.read();
    await Promise.all([big, small]);
    expect(stream.signal.aborted).toBe(false);
  });

  it("writes nothing more once the stream aborts", async () => {
    const stream = streamedQueryResponse({}, new AbortController().signal, {
      graceMs: 20,
      minimumBytesPerSecond: 1000,
    });
    const reader = stream.response.body?.getReader() as
      ReadableStreamDefaultReader<Uint8Array> | undefined;
    if (reader === undefined) throw new Error("No body");
    const first = stream.write("a\n");
    // Once the first piece is on its way, the next one waits behind it.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const queued = stream.write("b\n");
    // Nobody reads in time, so the first piece aborts the stream.
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    await expect(queued).rejects.toMatchObject({ name: "AbortError" });
    // The client then reads: the first piece was already handed to the
    // writer, the queued one never is.
    const read: string[] = [];
    const taken = (async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        read.push(decoder.decode(value));
      }
    })();
    await new Promise((resolve) => setTimeout(resolve, 50));
    stream.close();
    await taken;
    expect(read.join("")).toBe("a\n");
  });

  it("refuses a write waiting behind the one that aborts, at that one's deadline", async () => {
    const stream = streamedQueryResponse({}, new AbortController().signal, {
      graceMs: 20,
      minimumBytesPerSecond: 1000,
    });
    const first = stream.write("a\n");
    await new Promise((resolve) => setTimeout(resolve, 0));
    // Its own deadline is about a second later than the first's.
    const behind = stream.write(`${"b".repeat(999)}\n`);
    const started = performance.now();
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    await expect(behind).rejects.toMatchObject({ name: "AbortError" });
    expect(performance.now() - started).toBeLessThan(500);
  });
});
