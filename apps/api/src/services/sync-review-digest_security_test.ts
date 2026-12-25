import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { gitEnvironment } from "../../test/git-environment.js";
import { definitionDigest, Unverified } from "./definition-digest.js";
import definitionPaths from "./definition-paths.json" with { type: "json" };

// The CLI's catalog writer hashes this tree's files (definition_digest.py) to the same digest.
const TREE = fileURLToPath(
  new URL(
    "../../../cli/tests/verify/fixtures/definition_tree/",
    import.meta.url,
  ),
);

it.each([
  ...definitionPaths.directories.map((path) => ({ path, directory: true })),
  ...definitionPaths.files.map((path) => ({ path, directory: false })),
])(
  "agrees with the CLI on absent, valid and invalid root $path",
  ({ path, directory }) => {
    const root = fs.mkdtempSync(join(tmpdir(), "mb_definition_root_"));
    const repository = fileURLToPath(new URL("../../../../", import.meta.url));
    const cli = () =>
      execFileSync(
        "uv",
        [
          "run",
          "--no-sync",
          "python",
          "-c",
          "from pathlib import Path; import sys; " +
            "from metrics_book.definition_digest import definition_digest, DefinitionError\n" +
            "try: print(definition_digest(Path(sys.argv[1])))\n" +
            "except DefinitionError: print('refused')\n",
          root,
        ],
        { cwd: repository, encoding: "utf8", timeout: 30_000 },
      ).trim();
    const blob = {
      path,
      type: "blob",
      mode: "100644",
      sha: "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391",
    };
    const tree = { path, type: "tree", mode: "040000", sha: "a".repeat(40) };
    try {
      expect(definitionDigest([])).toBe(cli());
      if (directory) fs.writeFileSync(join(root, path), "");
      else fs.mkdirSync(join(root, path));
      expect(cli()).toBe("refused");
      expect(() => definitionDigest([directory ? blob : tree])).toThrow(
        Unverified,
      );
      fs.rmSync(join(root, path), { recursive: true });
      if (directory) fs.mkdirSync(join(root, path));
      else fs.writeFileSync(join(root, path), "");
      expect(definitionDigest([directory ? tree : blob])).toBe(cli());
      for (const invalid of [
        { type: "blob", mode: "120000" },
        { type: "commit", mode: "160000" },
      ])
        expect(() => definitionDigest([{ ...blob, ...invalid }])).toThrow(
          Unverified,
        );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

it("hashes git's tree of the shared fixture to the digest the CLI computes from files", () => {
  const tree = execFileSync("git", ["ls-files", "-s", "."], {
    cwd: TREE,
    encoding: "utf8",
  })
    .trim()
    .split("\n")
    .map((line) => {
      const [, mode = "", sha = "", path = ""] =
        /^(\d+) ([0-9a-f]{40}) 0\t(.+)$/.exec(line) ?? [];
      return { path, mode, type: "blob", sha };
    });
  expect(definitionDigest(tree)).toBe(
    fs.readFileSync(`${TREE}expected_digest.txt`, "utf8").trim(),
  );
});

it.each([
  [
    "transform/package-lock.yml",
    "packages: []\n",
    "packages: []\nsha1_hash: changed\n",
  ],
  [
    "stack.yml",
    "warehouse: {type: duckdb, settings: {}}\n",
    "warehouse: {type: postgres, settings: {}}\n",
  ],
  [
    "stack.yml",
    "warehouse: {type: duckdb, settings: {}}\n",
    "warehouse: {type: duckdb, settings: {path: other.duckdb}}\n",
  ],
])("agrees with the CLI when %s changes", (path, before, after) => {
  const root = fs.mkdtempSync(join(tmpdir(), "mb_sync_review_digest_"));
  const repository = fileURLToPath(new URL("../../../../", import.meta.url));
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      env: gitEnvironment(root),
      encoding: "utf8",
    });
  try {
    fs.cpSync(TREE, root, { recursive: true });
    git("init", "--quiet");
    for (const path of [
      "transform/target/manifest.json",
      "transform/dbt_packages/utils/macro.sql",
      "transform/logs/dbt.log",
      "transform/.DS_Store",
      "transform/.env.private",
      "semantic/.anfra/local.json",
      "pipelines/__pycache__/shop.pyc",
    ]) {
      expect(() =>
        definitionDigest([
          { path, mode: "100644", type: "blob", sha: "a".repeat(40) },
        ]),
      ).toThrow(Unverified);
    }
    expect(
      definitionDigest([
        {
          path: "scripts/__pycache__/a.pyc",
          mode: "100644",
          type: "blob",
          sha: "a".repeat(40),
        },
      ]),
    ).toBe(definitionDigest([]));
    const digests = [];
    for (const contents of [before, after]) {
      fs.writeFileSync(join(root, path), contents);
      git("add", "--all");
      const tree = git("ls-files", "-s")
        .trim()
        .split("\n")
        .map((line) => {
          const [metadata = "", path = ""] = line.split("\t");
          const [mode = "", sha = ""] = metadata.split(" ");
          return { path, mode, sha, type: "blob" };
        });
      const digest = definitionDigest(tree);
      const cli = execFileSync(
        "uv",
        [
          "run",
          "--no-sync",
          "python",
          "-c",
          "from pathlib import Path; import sys; from metrics_book.definition_digest import definition_digest; print(definition_digest(Path(sys.argv[1])))",
          root,
        ],
        { cwd: repository, encoding: "utf8" },
      ).trim();
      expect(digest).toBe(cli);
      digests.push(digest);
    }
    expect(digests[0]).not.toBe(digests[1]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it.each([
  ["semantic/models/orders.aml", true],
  ["semantic/apps/report.html", true],
  ["semantic/apps/nested/_meta.yaml", true],
  ["semantic/metric_tree/nested/metric_tree.yml", true],
  ["semantic/metric_values.yml", true],
  ["semantic/notes.md", false],
  ["semantic/.gitkeep", false],
  ["semantic/scripts/dev_anfra.py", false],
  ["semantic/golden_queries/orders.yml", false],
  ["semantic/model.AML", false],
  ["semantic/other/report.html", false],
  ["semantic/_meta.yaml", false],
  ["semantic/nested/metric_values.yml", false],
  ["semantic/metric_tree.schema.json", false],
  ["semantic/orders.aml/child.aml", false],
  ["semantic/apps/report.html/nested.html", false],
  ["semantic/apps/_meta.yaml/nested.html", false],
  ["semantic/metric_tree/metric_tree.yml/child.aml", false],
  ["semantic/metric_values.yml/child.aml", false],
  ["semantic/apps/node_modules/report.html", false],
  ["semantic/node_modules/model.aml", false],
])("selects only runtime semantic inputs: %s", (path, selected) => {
  const digest = definitionDigest([
    { path, type: "blob", mode: "100644", sha: "a".repeat(40) },
  ]);
  expect(digest === definitionDigest([])).toBe(!selected);
  expect(() =>
    definitionDigest([
      { path, type: "blob", mode: "120000", sha: "a".repeat(40) },
    ]),
  ).toThrow(Unverified);
});

it.each([
  ["pages/overview.yml", true],
  ["pages/partners/[partner].yml", true],
  ["blocks/chart.js", true],
  ["blocks/nested/chart.js", false],
  ["blocks/nested/chart.mjs", false],
  ["blocks/nested/chart.ts", false],
  ["blocks/nested/chart.tsx", false],
  ["blocks/chart.mjs", false],
  ["blocks/chart.ts", false],
  ["blocks/chart.tsx", false],
  ["actions/note.yml", true],
  ["records/note.yml", true],
  ["connections/crm.yml", true],
  ["apps/purchasing.yml", true],
  ["handlers/publish_product.py", true],
  ["shell/tabs.js", true],
  ["shell/note.md", false],
  ["alerts/up.yml", true],
  ["goals/2026/team.yml", true],
  ["goals/notes.md", false],
  ["goals/x.yml/child.yml", false],
  ["pages/.gitkeep", false],
  ["blocks/notes.md", false],
  ["actions/binary.bin", false],
  ["records/script.py", false],
  ["connections/note.txt", false],
  ["alerts/note.md", false],
  ["pages/overview.yml/child.yml", false],
  ["blocks/chart.js/child.tsx", false],
  ["actions/nested/note.yml", false],
  ["records/nested/note.yml", false],
  ["connections/nested/crm.yml", false],
  ["apps/nested/purchasing.yml", false],
  ["handlers/note.md", false],
  ["alerts/nested/up.yml", false],
])("selects only definitions admitted to jobs: %s", (path, selected) => {
  const digest = definitionDigest([
    { path, type: "blob", mode: "100644", sha: "a".repeat(40) },
  ]);
  expect(digest === definitionDigest([])).toBe(!selected);
  expect(() =>
    definitionDigest([
      { path, type: "blob", mode: "120000", sha: "a".repeat(40) },
    ]),
  ).toThrow(Unverified);
});
