// Access by domain must not change what the demo's anonymous visitor or a
// marketing_viewer reads in the e-commerce template
// (docs/specs/2026-11-29-access-by-domain.md, decision 9 and Acceptance). The
// template declares its nine dataset domains and restricts none, so every
// viewer keeps what it read under the retired tag rule. This builds the
// example project's catalog with the build's own readers, reads it the way the
// api does at start, and asks the real Cerbos with the shipped policies.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { cerbosUrl } from "../../test/database.js";
import { anonymousPrincipal, loadAnonymous } from "./anonymous.js";
import { type AccessResource, createAuthorizer } from "./authorize.js";
import { loadDatasetCatalog } from "./catalog.js";
import type { Principal } from "./principal.js";

const repo = resolve(import.meta.dirname, "../../../..");
const example = join(repo, "examples/ecommerce");
const root = mkdtempSync(
  join(resolve("../../.metrics_book/state"), "template-views-"),
);
const cerbos = createAuthorizer(cerbosUrl());

beforeAll(() => {
  // Use the build's readers, so a drift in the baked format fails this suite.
  execFileSync(
    "uv",
    [
      "run",
      "python",
      "-c",
      `
from pathlib import Path
import json, sys
from metrics_book.dataset_catalog import catalog_json
from metrics_book.project.domains import load_domains
from metrics_book.project.model_domains import model_domains_document
source, target = map(Path, sys.argv[1:])
(target / "catalog").mkdir()
(target / "catalog/datasets.json").write_text(catalog_json(source))
flags = {name: each.restricted for name, each in load_domains(source).items()}
(target / "catalog/model_domains.json").write_text(
    json.dumps(model_domains_document({}, flags))
)
`,
      example,
      root,
    ],
    { cwd: repo },
  );
  // The demo's file: the anonymous visitor holds viewer.
  mkdirSync(join(root, "access"));
  writeFileSync(
    join(root, "access/anonymous.yml"),
    "version: 1\nroles: [viewer]\n",
  );
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

/**
 * What the retired rule decided from a dataset's tags: `<domain>_viewer` read
 * a dataset tagged exactly `domain:<domain>`, and viewer read any tagged
 * dataset unless a tag held `sensitiv` or `restricted`, or a character outside
 * printable ASCII.
 */
function retiredRule(roles: string[], tags: string[]): boolean {
  const domain = tags.some(
    (tag) =>
      tag.startsWith("domain:") && roles.includes(`${tag.slice(7)}_viewer`),
  );
  const restricts = tags.some(
    (tag) =>
      !/^[ -~]*$/u.test(tag) ||
      tag.toLowerCase().includes("sensitiv") ||
      tag.toLowerCase().includes("restricted"),
  );
  return domain || (roles.includes("viewer") && tags.length > 0 && !restricts);
}

const person = (roles: string[]): Principal => ({
  kind: "person",
  id: "template-views",
  roles,
  attributes: {},
  via: "browser",
  client_id: null,
});

it("keeps the anonymous visitor's and marketing_viewer's datasets in the template exactly as they were", async () => {
  const access = loadAnonymous(root, "1");
  if (access === null)
    throw new Error("the demo's anonymous file did not load");
  const catalog = loadDatasetCatalog(root, true);
  const names = catalog.names();
  // Every template dataset, none of them restricted.
  expect(names.length).toBeGreaterThanOrEqual(9);
  const resources = await Promise.all(
    names.map(async (id): Promise<AccessResource> => {
      const attr = await catalog.attributes(id);
      if (attr === null) throw new Error(`${id} is not in the catalog`);
      return { kind: "dataset", id, attr };
    }),
  );
  const tags = resources.map(({ attr }) =>
    Array.isArray(attr.tags) ? attr.tags.map(String) : [],
  );
  expect(resources.every(({ attr }) => attr.restricted === false)).toBe(true);
  const askers: [string, Principal, string[]][] = [
    ["anonymous", anonymousPrincipal(access, "browser"), access.roles],
    ["viewer", person(["viewer"]), ["viewer"]],
    ["marketing_viewer", person(["marketing_viewer"]), ["marketing_viewer"]],
  ];
  for (const [name, principal, roles] of askers)
    for (const action of ["describe", "query"]) {
      const decided = await cerbos.authorize(principal, action, resources);
      const before = tags.map((each) => retiredRule(roles, each));
      expect(
        Object.fromEntries(names.map((id, index) => [id, decided[index]])),
        `${name} ${action}`,
      ).toEqual(
        Object.fromEntries(names.map((id, index) => [id, before[index]])),
      );
    }
  // The anonymous visitor and viewer read every template dataset;
  // marketing_viewer reads exactly the marketing domain's.
  const anonymous = await cerbos.authorize(
    anonymousPrincipal(access, "browser"),
    "query",
    resources,
  );
  expect(anonymous.every(Boolean)).toBe(true);
  const marketing = await cerbos.authorize(
    person(["marketing_viewer"]),
    "query",
    resources,
  );
  expect(names.filter((_, index) => marketing[index])).toEqual(
    names.filter((_, index) => resources[index]?.attr.domain === "marketing"),
  );
  expect(marketing.some(Boolean)).toBe(true);
});
