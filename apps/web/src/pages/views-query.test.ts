import type * as apiClient from "../api/client";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { preloadViews, viewsQuery } from "./views-query";

vi.mock("../api/client", async (original) => {
  const module = await original<typeof apiClient>();
  return {
    ...module,
    api: module.createApi({
      baseUrl: "http://api.test",
      fetch: (request) => fetch(request),
    }),
  };
});

afterEach(() => {
  vi.restoreAllMocks();
});

const PERSON = { kind: "person", id: "person-1" };

/** Answers /me and the viewing context, and records every path asked. */
function serve(me: unknown, context: () => Response) {
  const asked: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation((request) => {
    if (!(request instanceof Request)) throw new Error("Expected a Request");
    const path = new URL(request.url).pathname;
    asked.push(path);
    if (path === "/api/v1/me") return Promise.resolve(Response.json(me));
    if (path === "/api/auth/impersonation/context")
      return Promise.resolve(context());
    if (path === "/api/v1/me/views")
      return Promise.resolve(Response.json({ views: [] }));
    return Promise.resolve(Response.json({}, { status: 404 }));
  });
  return asked;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

it("reads a person's views before the page draws, on their own account", async () => {
  const asked = serve(PERSON, () => Response.json(null));
  const client = new QueryClient();
  preloadViews(client, "management/profit");
  await vi.waitFor(() => {
    expect(
      client.getQueryData(viewsQuery("management/profit").queryKey),
    ).toEqual({ views: [] });
  });
  expect(asked.filter((path) => path === "/api/v1/me/views")).toHaveLength(1);
});

it("asks nothing while viewing as someone, for anyone but a person, or when the context fails", async () => {
  const cases: [unknown, () => Response][] = [
    [
      PERSON,
      () =>
        Response.json({
          actor: { id: "admin" },
          target: { id: "person-2" },
          remaining_seconds: 600,
        }),
    ],
    [PERSON, () => Response.json({ ended: true })],
    [PERSON, () => Response.json({ code: "unavailable" }, { status: 503 })],
    [{ kind: "anonymous" }, () => Response.json(null)],
    [{ kind: "service_account", id: "sa-1" }, () => Response.json(null)],
  ];
  for (const [me, context] of cases) {
    const asked = serve(me, context);
    preloadViews(
      new QueryClient({ defaultOptions: { queries: { retry: false } } }),
      "management/profit",
    );
    for (let i = 0; i < 5; i++) await settle();
    expect(asked).not.toContain("/api/v1/me/views");
    vi.restoreAllMocks();
  }
});
