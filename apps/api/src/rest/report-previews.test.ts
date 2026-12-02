import { expect, it, vi } from "vitest";
import type { Principal } from "../access/principal.js";
import type { Resource } from "../auth/authenticate.js";
import type { createReportPreviews } from "../services/report-previews.js";
import { reportPreviewRoutes } from "./report-previews.js";

const PRINCIPAL: Principal = {
  kind: "service_account",
  id: "preview_probe",
  roles: ["viewer"],
  attributes: {},
  via: "api",
  client_id: null,
};
const RESOURCE: Resource = {
  url: "http://localhost/api/v1",
  via: "api",
  sessionCookie: false,
  metadataUrl: null,
  scope: "read",
};

function routeFor(modes: Parameters<typeof reportPreviewRoutes>[4]) {
  const get = vi.fn().mockResolvedValue(Buffer.from([0x89]));
  const previews = { get } as unknown as ReturnType<
    typeof createReportPreviews
  >;
  const routes = reportPreviewRoutes(
    () => Promise.resolve(PRINCIPAL),
    RESOURCE,
    previews,
    undefined,
    modes,
  );
  return { routes, get };
}

it("answers the only mode a one-mode project offers when the other is asked", async () => {
  const { routes, get } = routeFor(["dark"]);
  const response = await routes.request(
    "/reports/sales.html/preview?theme=light",
  );
  expect(response.status).toBe(200);
  expect(get).toHaveBeenCalledWith(
    PRINCIPAL,
    "sales.html",
    "dark",
    undefined,
    expect.any(Function),
  );
});

it("answers the asked mode when the project offers both", async () => {
  const { routes, get } = routeFor(["light", "dark"]);
  await routes.request("/reports/sales.html/preview?theme=light");
  expect(get).toHaveBeenCalledWith(
    PRINCIPAL,
    "sales.html",
    "light",
    undefined,
    expect.any(Function),
  );
});
