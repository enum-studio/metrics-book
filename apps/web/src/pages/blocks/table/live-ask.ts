/*
 * The one place the browser asks an app for a live column. The api calls
 * nobody (D17): the browser does, with a token for that one part, and what
 * comes back is untrusted until live-data.ts has read it. The limits of what
 * may leave are held here, beside the call.
 */
import { drawableOrigin } from "../../../apps/address";
import { LIVE_KEYS } from "./live-data";

/** How long an app has to answer. */
export const LIVE_MS = 10_000;
/** The largest answer read. */
export const LIVE_BYTES = 512 * 1024;

/** Whether `url` is an address at the app's own origin, never ours. */
export const appAddress = (url: string, origin: string) =>
  drawableOrigin(origin, window.location) && new URL(url).origin === origin;

export async function withLimit<T>(
  signal: AbortSignal,
  run: (limited: AbortSignal) => Promise<T>,
): Promise<T> {
  const limit = new AbortController();
  const stop = () => {
    limit.abort();
  };
  signal.addEventListener("abort", stop, { once: true });
  const timer = setTimeout(stop, LIVE_MS);
  try {
    signal.throwIfAborted();
    return await run(limit.signal);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  }
}

export async function askPart({
  url,
  origin,
  token,
  contract,
  keys,
  signal,
}: {
  url: string;
  /** The app's origin, as its file declares it. */
  origin: string;
  token: string;
  contract: string;
  keys: readonly string[];
  signal: AbortSignal;
}): Promise<unknown> {
  if (!appAddress(url, origin))
    throw new Error("The app's address is not one a page can ask.");
  if (keys.length > LIVE_KEYS)
    throw new Error("Too many keys for one request.");
  return withLimit(signal, async (limited) => {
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
      signal: limited,
    };
    const response = await fetch(url, request);
    if (response.status !== 200)
      throw new Error(`The app answered ${String(response.status)}.`);
    return JSON.parse(await bounded(response)) as unknown;
  });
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
