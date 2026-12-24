import { expect, it } from "vitest";
import {
  ApiError,
  createApi,
  failed,
  NEUTRAL_WORDING,
  read,
  type RefusalCode,
} from "./index.js";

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

it("passes on the token function's own failure, a TypeError too", async () => {
  const { sent, fetch } = recorder();
  for (const thrown of [
    new TypeError("session.refresh is not a function"),
    new Error("the sign-in expired"),
  ]) {
    const api = createApi({
      baseUrl: ORIGIN,
      fetch,
      token: () => {
        throw thrown;
      },
    });
    const answer = read(api.GET("/api/v1/me"));
    await expect(answer).rejects.toBe(thrown);
    await expect(answer).rejects.not.toBeInstanceOf(ApiError);
  }
  expect(sent).toEqual([]);
});

it("still reads a fetch that got no answer as unreachable", async () => {
  const api = createApi({
    baseUrl: ORIGIN,
    fetch: () => Promise.reject(new TypeError("fetch failed")),
    token: () => "service-key",
  });
  await expect(read(api.GET("/api/v1/me"))).rejects.toMatchObject({
    kind: "unreachable",
    status: 0,
  });
});

it("refuses a token for any origin but https or this machine's http", () => {
  const token = () => "service-key";
  for (const baseUrl of [
    "http://metrics.example.com",
    "http://192.0.2.10:8080",
    "http://localhost.example.com",
    "ftp://metrics.example.com",
    "",
    "/api",
  ])
    expect(() => createApi({ baseUrl, token }), baseUrl).toThrow(
      /createApi with a token/u,
    );
  for (const baseUrl of [
    ORIGIN,
    "https://metrics.example.com:8443",
    "http://localhost",
    "http://localhost:5173",
    "http://127.0.0.1:3000",
    "http://[::1]:3000",
  ])
    expect(() => createApi({ baseUrl, token }), baseUrl).not.toThrow();
  // The session cookie mode is the stack's own pages, on their own origin.
  expect(() => createApi({ baseUrl: "" })).not.toThrow();
});

it("refuses a per-request baseUrl that would send the token in the clear", async () => {
  const { sent, fetch } = recorder();
  let asked = 0;
  const api = createApi({
    baseUrl: ORIGIN,
    fetch,
    token: () => {
      asked++;
      return "service-key";
    },
  });
  for (const baseUrl of [
    "http://192.0.2.10:8080",
    "http://metrics.example.com",
    "http://localhost.example.com",
  ]) {
    const answer = read(api.GET("/api/v1/me", { baseUrl }));
    await expect(answer, baseUrl).rejects.toThrow(
      /createApi with a token sends it only over https/u,
    );
    await expect(answer, baseUrl).rejects.not.toBeInstanceOf(ApiError);
  }
  expect(sent).toEqual([]);
  expect(asked).toBe(0);
  // The same rule as createApi: https anywhere, plain http to this machine.
  for (const baseUrl of ["https://other.example.com", "http://127.0.0.1:3000"])
    await read(api.GET("/api/v1/me", { baseUrl }));
  expect(sent.map((request) => request.headers.get("Authorization"))).toEqual([
    "Bearer service-key",
    "Bearer service-key",
  ]);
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
    error: "access.last_admin",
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
    NEUTRAL_WORDING.readOnlyView,
  ]);
  expect(failed(500, "<html>").kind).toBe("unknown");
});

it("speaks neutrally by default and in the caller's words when given them", async () => {
  const words = {
    unreachable: "Offline.",
    unknown: (status: number) => `Odd ${String(status)}.`,
    readOnlyView: "Read only.",
  };
  // No message names a page, a reload or a log: a server reads them as they are.
  for (const sentence of [
    NEUTRAL_WORDING.unreachable,
    NEUTRAL_WORDING.unknown(502),
    NEUTRAL_WORDING.readOnlyView,
  ])
    expect(sentence).not.toMatch(/page|reload|log|account/iu);
  expect(failed(502, "<html>").message).toBe(NEUTRAL_WORDING.unknown(502));
  expect(failed(502, "<html>", undefined, words).message).toBe("Odd 502.");
  const view = { error: "forbidden", code: "access.impersonation_read_only" };
  expect(failed(403, view, undefined, words).message).toBe("Read only.");
  await expect(
    read(Promise.reject(new TypeError("fetch failed"))),
  ).rejects.toMatchObject({
    kind: "unreachable",
    message: NEUTRAL_WORDING.unreachable,
  });
  await expect(
    read(Promise.reject(new TypeError("fetch failed")), words),
  ).rejects.toMatchObject({ message: "Offline." });
});

it("carries the API's own code, typed as the union of its refusal codes", () => {
  const refused = failed(404, {
    error: "metric_not_found",
    message: "No metric by that name is available to you.",
    field: "name",
    value: null,
    rule: null,
    suggestion: "Search for a metric you can read.",
  });
  // A code the document does not list fails the type check.
  const code: RefusalCode | undefined = refused.detail?.error;
  expect(code).toBe("metric_not_found");
  // @ts-expect-error: an auth refusal's code is not one of the refusal codes.
  const notACode: RefusalCode = "unauthorized";
  expect(notACode).toBe("unauthorized");
  // Better Auth's shape is not the API's own refusal.
  expect(
    failed(404, { code: "not_found", message: "Person not found." }).detail
      ?.error,
  ).toBeUndefined();
});

it("carries the row an action would send only where it is whole", () => {
  const row = {
    read_at: "2026-12-24T09:12:00Z",
    digest: "d",
    columns: [
      { name: "products.name", label: "Name", value: "Mug", type: "text" },
      { name: "products.on_sale", value: null, type: null },
      { name: "products.price", format: "0.00", value: "1.5", type: "number" },
    ],
  };
  const refusal = (given: unknown) =>
    failed(409, {
      error: "actions.row_changed",
      message: "Nothing was sent.",
      row: given,
    }).detail;
  expect(refusal(row)?.row).toEqual(row);
  const name = { dimension: "products.title", text: "Red mug", hidden: false };
  expect(refusal({ ...row, name })?.row).toEqual({ ...row, name });
  // A column that cannot be shown must not go unsaid beside the others.
  for (const broken of [
    "x",
    { ...row, digest: 1 },
    { ...row, name: { ...name, text: 7 } },
    { ...row, name: "Red mug" },
    { ...row, columns: [...row.columns, { name: "products.cost", value: 3 }] },
  ])
    expect(refusal(broken)).not.toHaveProperty("row");
});

it("carries the columns a press is refused for, or none where one is not whole", () => {
  const refusal = (columns: unknown) =>
    failed(403, {
      error: "actions.row_held",
      message: "It may not be sent.",
      columns,
    }).detail;
  const columns = [{ name: "products.cost", label: "Cost" }, { name: "a.b" }];
  expect(refusal(columns)?.columns).toEqual(columns);
  for (const broken of ["x", [{ label: "Cost" }], [{ name: "a.b", label: 1 }]])
    expect(refusal(broken)).not.toHaveProperty("columns");
});
