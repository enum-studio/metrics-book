import { expect, it } from "vitest";
import { createApp } from "../app.js";
import { build, from, pool, migrator } from "../../test/service-account.js";
import { logger } from "../../test/log-sink.js";

it.each([
  "/report-preview",
  "/report-preview-frame",
  "/report-preview/assets/absent-12345678.js",
])("does not cache an uncredentialed %s or audit static code", async (path) => {
  const world = build([]);
  const app = createApp({
    pool,
    auth: world.auth,
    logger,
    gitSha: "preview-headers",
  });
  const response = await from(app, path);
  expect(response.status).toBe(401);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("location")).toBeNull();
  const events = await migrator.query(
    "select id from audit_event where request_id=$1",
    [response.headers.get("x-request-id")],
  );
  expect(events.rows).toEqual([]);
});
