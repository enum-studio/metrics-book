import { QueryClient } from "@tanstack/react-query";
import { createApi } from "../api/client";
import { expect, it } from "vitest";
import { PreviewBusy, previewQuery, previewResponse } from "./data";

it("retries a busy preview once after its Retry-After delay", () => {
  const options = previewQuery("sample.html", "light");
  if (
    typeof options.retry !== "function" ||
    typeof options.retryDelay !== "function"
  )
    throw new Error("Missing preview retry policy");
  const error = new PreviewBusy(2100);
  expect(options.retry(0, error)).toBe(true);
  expect(options.retry(1, error)).toBe(false);
  expect(options.retry(0, new TypeError("Network unavailable"))).toBe(false);
  expect(options.retryDelay(0, error)).toBe(2100);
});
it("sends each preview's theme in the real client's request", async () => {
  expect(previewQuery("sample.html", "light").queryKey).not.toEqual(
    previewQuery("sample.html", "dark").queryKey,
  );
  for (const theme of ["light", "dark"] as const) {
    const client = createApi({ baseUrl: "https://metrics.example.test" });
    const abort = new AbortController();
    const requests: URL[] = [];
    client.use({
      onRequest({ request }) {
        requests.push(new URL(request.url));
        // Observe the production client's request, then abort before opening a socket.
        abort.abort();
      },
    });
    const options = previewQuery("executive/sample.html", theme, client);
    if (typeof options.queryFn !== "function")
      throw new Error("No preview query");
    await expect(
      options.queryFn({
        client: new QueryClient(),
        signal: abort.signal,
        queryKey: options.queryKey,
        meta: undefined,
      }),
    ).rejects.toThrow();
    expect(requests).toHaveLength(1);
    expect(requests[0]?.searchParams.get("theme")).toBe(theme);
    expect(decodeURIComponent(requests[0]?.pathname ?? "")).toBe(
      "/api/v1/reports/executive/sample.html/preview",
    );
  }
});

it("turns an actual 503 response into the retry policy's error", () => {
  expect(() =>
    previewResponse(
      undefined,
      new Response(null, { status: 503, headers: { "Retry-After": "2" } }),
    ),
  ).toThrow(PreviewBusy);
  try {
    previewResponse(
      undefined,
      new Response(null, { status: 503, headers: { "Retry-After": "2" } }),
    );
  } catch (error) {
    expect(error).toMatchObject({ delay: 2000 });
  }
  expect(
    previewResponse(undefined, new Response(null, { status: 404 })),
  ).toBeNull();
});
