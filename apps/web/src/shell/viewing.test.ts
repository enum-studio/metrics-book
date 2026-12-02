import { afterEach, expect, it, vi } from "vitest";
import { api } from "../api/client";
import { readShared, writeShared } from "../pages/shared-filters";
import { returnToOwnAccount, viewAs } from "./viewing";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

function answering(data: unknown) {
  const assign = vi.fn();
  vi.stubGlobal("location", { origin: "http://localhost", assign });
  const post = vi
    .spyOn(api, "POST")
    .mockResolvedValue({ data, response: new Response("{}") });
  return { assign, post };
}

it("forgets the admin's shared filter values when a view as another person starts", async () => {
  writeShared({ country: ["DK"] }, "viewer");
  const { assign, post } = answering({});
  await viewAs("person-1");
  expect(post).toHaveBeenCalledWith(
    "/api/auth/impersonation/start",
    expect.objectContaining({ body: { person_id: "person-1" } }),
  );
  expect(readShared("viewer")).toEqual({});
  expect(assign).toHaveBeenCalledWith("/");
});

it("keeps the shared values when the api refuses to start the view", async () => {
  writeShared({ country: ["DK"] }, "viewer");
  vi.stubGlobal("location", { origin: "http://localhost", assign: vi.fn() });
  vi.spyOn(api, "POST").mockResolvedValue({
    error: { code: "forbidden" },
    response: new Response("{}", { status: 403 }),
  });
  await expect(viewAs("person-1")).rejects.toThrow();
  expect(readShared("viewer")).toEqual({ country: ["DK"] });
});

it("forgets the values set while viewing when the view ends", async () => {
  writeShared({ channel: ["web"] }, "viewer");
  const { assign } = answering({ return_to: "/admin/people" });
  await returnToOwnAccount();
  expect(readShared("viewer")).toEqual({});
  expect(assign).toHaveBeenCalledWith("/admin/people");
});
