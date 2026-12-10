import { expect, it } from "vitest";
import { ApiError, createApi, failed, read, READ_ONLY_VIEW } from "./index.js";

const ORIGIN = "https://metrics.example.com";

/** A fetch that keeps every request and answers each with an empty person. */
function recorder() {
  const sent: Request[] = [];
  const fetch = (request: Request) => {
    sent.push(request);
    return Promise.resolve(Response.json({}, { status: 200 }));
  };
  return { sent, fetch };
}

it("sends the session cookie and no bearer header without a token", async () => {
  const { sent, fetch } = recorder();
  await read(createApi({ baseUrl: ORIGIN, fetch }).GET("/api/v1/me"));
  expect(sent).toHaveLength(1);
  expect(sent[0]?.credentials).toBe("include");
  expect(sent[0]?.headers.has("Authorization")).toBe(false);
});

it("sends the token as a bearer header and never the cookie", async () => {
  const { sent, fetch } = recorder();
  const issued = ["first-token", "refreshed-token"];
  let calls = 0;
  const api = createApi({
    baseUrl: ORIGIN,
    fetch,
    // Async, and a new token each time: a caller that refreshes in between.
    token: async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      return issued[calls++] ?? "spent";
    },
  });
  await read(api.GET("/api/v1/me"));
  await read(api.GET("/api/v1/me"));
  expect(calls).toBe(2);
  expect(sent.map((request) => request.headers.get("Authorization"))).toEqual([
    "Bearer first-token",
    "Bearer refreshed-token",
  ]);
  expect(sent.map((request) => request.credentials)).toEqual(["omit", "omit"]);
  expect(sent.every((request) => !request.headers.has("Cookie"))).toBe(true);
  expect(sent[0]?.url).toBe(`${ORIGIN}/api/v1/me`);
});

it("takes a token function that answers at once", async () => {
  const { sent, fetch } = recorder();
  const api = createApi({ baseUrl: ORIGIN, fetch, token: () => "service-key" });
  await read(api.GET("/api/v1/me"));
  expect(sent[0]?.headers.get("Authorization")).toBe("Bearer service-key");
});

it("sends nothing when the token function has no token", async () => {
  const { sent, fetch } = recorder();
  const api = createApi({ baseUrl: ORIGIN, fetch, token: () => "" });
  const answer = read(api.GET("/api/v1/me"));
  await expect(answer).rejects.toThrow("no access token");
  await expect(answer).rejects.not.toBeInstanceOf(ApiError);
  expect(sent).toEqual([]);
});

it("keeps the api's refusal code, sentence and the suggestion that would pass", () => {
  const refused = failed(409, {
    error: "access.last_admin",
    message: "Keep an active direct admin.",
    field: "roles",
    value: null,
    rule: "at least one active direct admin",
    suggestion:
      "Grant another verified person admin before removing this admin.",
  });
  expect(refused.kind).toBe("access.last_admin");
  expect(refused.message).toBe("Keep an active direct admin.");
  expect(refused.detail).toEqual({
    field: "roles",
    value: null,
    rule: "at least one active direct admin",
    suggestion:
      "Grant another verified person admin before removing this admin.",
  });
});

it("reads Better Auth's code and message, and the read-only view's bare code", () => {
  const auth = failed(404, { code: "not_found", message: "Person not found." });
  expect([auth.kind, auth.message]).toEqual(["not_found", "Person not found."]);
  const view = failed(403, {
    error: "forbidden",
    code: "access.impersonation_read_only",
  });
  expect([view.kind, view.message]).toEqual([
    "access.impersonation_read_only",
    READ_ONLY_VIEW,
  ]);
  expect(failed(500, "<html>").kind).toBe("unknown");
});
