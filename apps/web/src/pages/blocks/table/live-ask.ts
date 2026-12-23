/*
 * The one place the browser asks an app for a live column. The api calls
 * nobody (D17): the browser does, with a token for that one part, and what
 * comes back is untrusted until live-data.ts has read it.
 */

/** How long an app has to answer. */
export const LIVE_MS = 10_000;
/** The largest answer read. */
export const LIVE_BYTES = 512 * 1024;

export async function askPart({
  url,
  token,
  contract,
  keys,
  signal,
}: {
  url: string;
  token: string;
  contract: string;
  keys: readonly string[];
  signal: AbortSignal;
}): Promise<unknown> {
  const limit = new AbortController();
  const stop = () => {
    limit.abort();
  };
  signal.addEventListener("abort", stop, { once: true });
  const timer = setTimeout(stop, LIVE_MS);
  try {
    signal.throwIfAborted();
    const request: RequestInit = {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ contract, keys }),
      mode: "cors",
      credentials: "omit",
      redirect: "error",
      referrerPolicy: "no-referrer",
      cache: "no-store",
      signal: limit.signal,
    };
    const response = await fetch(url, request);
    if (response.status !== 200)
      throw new Error(`The app answered ${String(response.status)}.`);
    return JSON.parse(await bounded(response)) as unknown;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  }
}

/** The body as text, read no further than the limit. */
async function bounded(response: Response): Promise<string> {
  if (response.body === null) throw new Error("The app answered nothing.");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > LIVE_BYTES) {
      await reader.cancel();
      throw new Error("The app's answer is too large.");
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}
