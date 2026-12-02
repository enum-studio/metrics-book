import { readFileSync, realpathSync } from "node:fs";
import { createRequire, findPackageJSON } from "node:module";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { z } from "zod";
import api from "../package.json" with { type: "json" };

// pg-connection-string's exports map hides its package.json from require, so
// find each copy's manifest from the package itself.
it("pins the host admission parser to pg's own dependency", () => {
  const pg = pathToFileURL(
    createRequire(import.meta.url).resolve("pg/package.json"),
  );
  const path = findPackageJSON("pg-connection-string", pg);
  if (path === undefined)
    throw new Error("pg cannot resolve pg-connection-string");
  const parser = z
    .object({ version: z.string() })
    .parse(JSON.parse(readFileSync(path, "utf8")));
  expect(parser.version).toBe(api.dependencies["pg-connection-string"]);
  const own = findPackageJSON("pg-connection-string", import.meta.url);
  if (own === undefined)
    throw new Error("the api cannot resolve pg-connection-string");
  // pnpm links the api's copy; one real file means one parser.
  expect(realpathSync(path)).toBe(realpathSync(own));
});
