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
});
