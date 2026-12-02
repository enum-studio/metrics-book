import { expect, it } from "vitest";
import { failed, READ_ONLY_VIEW } from "./client";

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
