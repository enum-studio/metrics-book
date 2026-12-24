// What the three provider clients share: one POST with the operator's key, and
// no words of a provider's or of a question's in anything that comes back as a
// failure.
import { z } from "zod";
import type { guardedFetch } from "../http/guarded-fetch.js";
import type { ProviderAnswer, Usage } from "./provider.js";

export const tokenCount = z.number().int().min(0).max(10_000_000);

/** The key, or an error at start: it goes into one request header as it is. */
export function headerKey(provider: string, apiKey: string): string {
  if (!/^[!-~]+$/.test(apiKey))
    throw new Error(
      `the ${provider} API key must be one header value of visible ASCII`,
    );
  return apiKey;
}

export type Posted =
  { body: unknown } | { why: "unavailable" | "unreadable"; status?: number };

/** One request, never repeated: a second would be billed beside the hold. */
export async function postJson(
  send: typeof guardedFetch,
  url: string,
  headers: Record<string, string>,
  body: unknown,
  signal: AbortSignal | undefined,
): Promise<Posted> {
  let response: Response;
  try {
    response = await send(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      ...(signal && { signal }),
    });
  } catch {
    // The cause is dropped on purpose: a transport error can hold the request.
    return { why: "unavailable" };
  }
  if (response.status !== 200)
    return { why: "unavailable", status: response.status };
  try {
    return { body: JSON.parse(await response.text()) as unknown };
  } catch {
    return { why: "unreadable" };
  }
}

/** The JSON an answer's text holds, with what it was billed. */
export function replyIn(
  text: string,
  billed: { model: string; usage: Usage },
): ProviderAnswer {
  try {
    return { reply: JSON.parse(text) as unknown, ...billed };
  } catch {
    return { why: "unreadable", ...billed };
  }
}
