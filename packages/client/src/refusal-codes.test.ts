import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { expect, it } from "vitest";
import { failed, isRefusalCode } from "./index.js";
import { REFUSAL_CODES } from "./refusal-codes.js";

it("sets the API's code without a suggestion beside it, as a rate limit sends it", () => {
  const limited = failed(
    429,
    { error: "rate_limited", message: "Too many requests. Retry in 30 s." },
    30,
  );
  expect(limited.kind).toBe("rate_limited");
  expect(limited.detail?.error).toBe("rate_limited");
  expect(limited.retryAfter).toBe(30);
});

it("leaves out a code the API's refusals never carry, such as an OAuth error or one answered before any route", () => {
  for (const error of ["invalid_token", "origin_refused", "body_too_large"]) {
    const refused = failed(400, { error, message: "No." });
    expect(refused.kind, error).toBe(error);
    expect(refused.detail?.error, error).toBeUndefined();
    expect(isRefusalCode(error), error).toBe(false);
  }
});

it("lists exactly the codes of the OpenAPI document's Refusal schema", () => {
  const document = JSON.parse(
    readFileSync(
      new URL("../../../apps/api/openapi.json", import.meta.url),
      "utf8",
    ),
  ) as {
    components: {
      schemas: { Refusal: { properties: { error: { enum: string[] } } } };
    };
  };
  expect(REFUSAL_CODES).toEqual(
    document.components.schemas.Refusal.properties.error.enum,
  );
});

it("resolves @metrics-book/client/openapi.json in the workspace, as it does from npm", () => {
  const resolved: unknown = createRequire(import.meta.url)(
    "@metrics-book/client/openapi.json",
  );
  expect(resolved).toEqual(
    JSON.parse(
      readFileSync(
        new URL("../../../apps/api/openapi.json", import.meta.url),
        "utf8",
      ),
    ),
  );
});
