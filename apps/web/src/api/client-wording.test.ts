import { expect, it } from "vitest";
import { failed, READ_ONLY_VIEW, read } from "./client";

// The package's own sentences are neutral for any caller; the web app speaks
// to a person on its pages and says what to do next.
it("says what to do next when no answer arrived or the answer says nothing", async () => {
  await expect(
    read(Promise.reject(new TypeError("fetch failed"))),
  ).rejects.toMatchObject({
    kind: "unreachable",
    message:
      "The server could not be reached. Check your connection, then reload the page.",
  });
  expect(failed(500, "<html>").message).toContain("Reload the page");
});

it("tells a person viewing as another to return to their account", () => {
  expect(
    failed(403, { error: "forbidden", code: "access.impersonation_read_only" })
      .message,
  ).toBe(READ_ONLY_VIEW);
});
