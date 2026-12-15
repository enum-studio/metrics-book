import { afterEach, beforeEach, expect, it } from "vitest";
import {
  AREAS,
  mapTiles,
  NAMES,
  storeTile,
  TILE_BYTES,
  TILE_GZIP,
  TILE_PATH,
  TILE_VERSION,
} from "../../test/map-tiles.js";
import { logger } from "../../test/log-sink.js";
import {
  build,
  from,
  migrator,
  pool,
  signIn,
  withApiKeys,
} from "../../test/service-account.js";
import { createApp } from "../app.js";
import { apiKeyRuntime } from "../auth/api-keys.js";
import type { Auth } from "../auth/auth.js";

const INDEX = "/api/v1/map-tiles";
const credit = {
  label: "© OpenStreetMap",
  url: "https://www.openstreetmap.org/copyright",
};
const appFor = (auth: Auth) =>
  createApp({
    pool,
    auth,
    apiKeys: apiKeyRuntime(pool),
    logger,
    gitSha: "test",
    mapTiles: mapTiles(pool),
  });
const bytes = async (response: Response) =>
  Buffer.from(await response.arrayBuffer());

beforeEach(() => storeTile(migrator));
afterEach(() => migrator.query("delete from map_tile_set"));

it("refuses the index and a tile without a credential or with a junk one", async () => {
  const app = appFor(build([]).auth);
  for (const path of [INDEX, TILE_PATH])
    for (const headers of [
      {},
      { authorization: "Bearer junk" },
      { authorization: "Bearer mb_junk" },
      { authorization: `Bearer mb_pr_${"0".repeat(64)}` },
      { cookie: "better-auth.session_token=junk" },
    ] as Record<string, string>[])
      for (const method of ["GET", "HEAD"]) {
        const response = await from(app, path, { method, headers });
        expect(response.status, `${method} ${path}`).toBe(401);
        expect(response.headers.get("cache-control") ?? "").not.toMatch(
          /immutable|max-age=31536000/,
        );
      }
});

it("answers a signed-in person with the index and the tile as stored", async () => {
  const built = build([]);
  const app = appFor(built.auth);
  const headers = { cookie: await signIn(built, ["no_permissions"]) };
  const index = await from(app, INDEX, { headers });
  expect(index.status).toBe(200);
  expect(index.headers.get("cache-control")).toBe("private, no-store");
  expect(await index.json()).toEqual({
    version: TILE_VERSION,
    areas: AREAS,
    names: NAMES,
    credit,
  });
  const before = await migrator.query(
    "select count(*)::int as count from audit_event",
  );
  const tile = await from(app, TILE_PATH, {
    headers: { ...headers, "accept-encoding": "gzip, br" },
  });
  expect(tile.status).toBe(200);
  expect(Object.fromEntries(tile.headers)).toMatchObject({
    "content-type": "application/vnd.mapbox-vector-tile",
    "content-encoding": "gzip",
    "x-content-type-options": "nosniff",
    "cache-control": "private, max-age=31536000, immutable",
    vary: "Accept-Encoding",
  });
  expect(await bytes(tile)).toEqual(TILE_GZIP);
  expect(
    (await migrator.query("select count(*)::int as count from audit_event"))
      .rows,
  ).toEqual(before.rows);
});

it("opens the tile only for a client that says it does not take gzip", async () => {
  const built = build([]);
  const app = appFor(built.auth);
  const cookie = await signIn(built, ["viewer"]);
  for (const [accept, gzip] of [
    [undefined, true],
    ["x-gzip", true],
    ["identity", false],
    ["gzip;q=0", false],
    ["br", false],
    ["", false],
  ] as const) {
    const response = await from(app, TILE_PATH, {
      headers: {
        cookie,
        ...(accept !== undefined && { "accept-encoding": accept }),
      },
    });
    expect(response.status, accept).toBe(200);
    expect(response.headers.get("content-encoding"), accept).toBe(
      gzip ? "gzip" : null,
    );
    expect(await bytes(response), accept).toEqual(
      gzip ? TILE_GZIP : TILE_BYTES,
    );
  }
});

it("answers a service account's key, and refuses it once revoked", async () => {
  const keys = await withApiKeys({ roles: ["viewer"] });
  const { key, id } = await keys.make();
  const app = appFor(keys.built.auth);
  const headers = { authorization: `Bearer ${key}` };
  for (const path of [INDEX, TILE_PATH])
    expect((await from(app, path, { headers })).status, path).toBe(200);
  await migrator.query("update api_key set revoked_at = now() where id = $1", [
    id,
  ]);
  for (const path of [INDEX, TILE_PATH])
    expect((await from(app, path, { headers })).status, path).toBe(401);
});

it("refuses a tile that is not stored with 404 and a shape that cannot be one with 400", async () => {
  const built = build([]);
  const app = appFor(built.auth);
  const headers = { cookie: await signIn(built, ["viewer"]) };
  for (const path of [
    `${INDEX}/${TILE_VERSION}/10/487/392`,
    `${INDEX}/${"f".repeat(32)}/10/487/391`,
  ]) {
    const response = await from(app, path, { headers });
    expect(response.status, path).toBe(404);
    expect(response.headers.get("cache-control"), path).toBe("no-store");
    expect(await response.json()).toMatchObject({
      error: "map_tile_not_found",
      value: null,
    });
  }
  for (const path of [
    `${INDEX}/latest/10/487/391`,
    `${INDEX}/${TILE_VERSION.toUpperCase()}/10/487/391`,
    `${INDEX}/${TILE_VERSION}/16/0/0`,
    `${INDEX}/${TILE_VERSION}/10/1024/0`,
    `${INDEX}/${TILE_VERSION}/10/0/1024`,
    `${INDEX}/${TILE_VERSION}/10/487/391.pbf`,
    `${INDEX}/${TILE_VERSION}/10/487/-1`,
    `${INDEX}/${TILE_VERSION}/10/0487/391`,
    `${TILE_PATH}?x=1`,
    `${INDEX}?version=1`,
  ]) {
    const response = await from(app, path, { headers });
    expect(response.status, path).toBe(400);
    expect(response.headers.get("cache-control") ?? "").not.toMatch(
      /immutable/,
    );
  }
});

it("answers an empty index before the first set is stored", async () => {
  await migrator.query("delete from map_tile_set");
  const built = build([]);
  const app = appFor(built.auth);
  const headers = { cookie: await signIn(built, ["viewer"]) };
  const index = await from(app, INDEX, { headers });
  expect(index.status).toBe(200);
  expect(await index.json()).toEqual({
    version: null,
    areas: [],
    names: [],
    credit,
  });
  expect((await from(app, TILE_PATH, { headers })).status).toBe(404);
});
