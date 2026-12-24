import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { createGuardedFetch } from "../http/guarded-fetch.js";
import {
  reviewHost,
  SHA,
  BASE_SHA,
  HEAD_SHA,
} from "../../test/sync-review-host.js";
import {
  createReviewObjectCache,
  inspectSyncReview,
  MAX_REVIEWED_MERGES,
} from "./sync-review.js";
import definitionPaths from "./definition-paths.json" with { type: "json" };
import { definitionDigest } from "./definition-digest.js";
let host: Awaited<ReturnType<typeof reviewHost>>;
beforeAll(async () => {
  host = await reviewHost();
});
beforeEach(() => {
  host.reset();
});
afterAll(async () => host.close());
afterEach(() => {
  expect(
    host.requests.every(
      (request) => request.method === "GET" && host.replies.has(request.path),
    ),
  ).toBe(true);
});
const transport = () => createGuardedFetch(host.fetchOptions);
const inspect = (deployment = host.deployment) =>
  inspectSyncReview(deployment, "synthetic-read-token", transport());
it("proves the exact merged SHA, base ownership and read-only host traffic", async () => {
  expect(await inspect()).toMatchObject({
    verified: true,
    binding: host.deployment,
  });
  expect(host.requests.every((request) => request.method === "GET")).toBe(true);
  for (const sha of [BASE_SHA, SHA])
    for (const path of [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"])
      expect(
        host.requests.some(
          (request) => request.path === `/contents/${path}?ref=${sha}`,
        ),
      ).toBe(true);
});
it.each([401, 403, 404, 500])(
  "refuses host permission/outage status %s without disclosing its body",
  async (status) => {
    host.replies.set("/branches/main/protection", {
      status,
      body: { message: "sensitive failure" },
    });
    expect(await inspect()).toEqual({
      verified: false,
      code: "sync.review_unverified",
    });
  },
);
it.each([
  ["/branches/main", { protected: true, commit: { sha: BASE_SHA } }],
  ["/rules/branches/main", [{ type: "unknown" }]],
  ["/branches/main/protection", {}],
  [
    "/pulls/1/reviews?per_page=100",
    [
      {
        id: 1,
        state: "APPROVED",
        commit_id: BASE_SHA,
        user: { login: "owner" },
      },
    ],
  ],
  [
    "/pulls/1/reviews?per_page=100",
    [
      {
        id: 1,
        state: "APPROVED",
        commit_id: HEAD_SHA,
        user: { login: "author" },
      },
    ],
  ],
  [
    "/collaborators/owner/permission",
    { permission: "read", user: { login: "owner" } },
  ],
])("refuses unsupported or incomplete evidence at %s", async (path, body) => {
  host.replies.set(path, { body });
  expect((await inspect()).verified).toBe(false);
});
it.each([
  "",
  "* @attacker\n",
  "* @owner\n/jobs/ @attacker\n",
  "* @owner\n/transform/\n",
  "* @owner\n/pipelines/ @attacker\n",
  "* @owner\n/semantic/ @attacker\n",
  "* @owner\n/stack.yml @attacker\n",
  "* @owner\n/stack.yml\n",
  "* @owner\n.github/CODEOWNERS @attacker\n",
])(
  "refuses protected-base bootstrap or coverage change %j",
  async (content) => {
    // Identical bytes on the base and the tip pass the byte-identity check, so coverage must refuse.
    for (const revision of [BASE_SHA, SHA])
      host.replies.set(
        `/contents/.github/CODEOWNERS?ref=${revision}`,
        content
          ? {
              body: {
                type: "file",
                encoding: "base64",
                content: Buffer.from(content).toString("base64"),
              },
            }
          : { status: 404, body: {} },
      );
    expect(
      (
        await inspect({
          ...host.deployment,
          ownership_digest: createHash("sha256").update(content).digest("hex"),
        })
      ).verified,
    ).toBe(false);
  },
);
it("refuses unsupported hosts before making a request", async () => {
  expect(
    (
      await inspectSyncReview(
        { ...host.deployment, host: "other" },
        "synthetic",
        transport(),
      )
    ).verified,
  ).toBe(false);
  expect(host.requests).toEqual([]);
});
it("does not trust a supplied success assertion or a wrong digest", async () => {
  const supplied = {
    ...host.deployment,
    definition_digest: "e".repeat(64),
    verified: true,
  };
  expect(
    (await inspectSyncReview(supplied, "synthetic", transport())).verified,
  ).toBe(false);
});
it("refuses warehouse settings changed after the catalog digest was built", async () => {
  const tree = [
    { path: "syncs.yml", mode: "100644", type: "blob", sha: "d".repeat(40) },
    { path: "stack.yml", mode: "100644", type: "blob", sha: BASE_SHA },
  ];
  const definition_digest = definitionDigest(tree);
  const changed = tree.map((entry) =>
    entry.path === "stack.yml" ? { ...entry, sha: HEAD_SHA } : entry,
  );
  host.replies.set(`/git/trees/${"e".repeat(40)}?recursive=1`, {
    body: { sha: "e".repeat(40), truncated: false, tree: changed },
  });
  expect(
    (await inspect({ ...host.deployment, definition_digest })).verified,
  ).toBe(false);
});
it.each(["CODEOWNERS", "docs/CODEOWNERS"])(
  "uses effective %s when earlier locations are absent",
  async (location) => {
    for (const revision of [BASE_SHA, SHA]) {
      const original = host.replies.get(
        `/contents/.github/CODEOWNERS?ref=${revision}`,
      );
      if (!original) throw new Error("Missing ownership fixture");
      host.replies.set(`/contents/.github/CODEOWNERS?ref=${revision}`, {
        status: 404,
        body: {},
      });
      host.replies.set(`/contents/${location}?ref=${revision}`, original);
    }
    expect((await inspect()).verified).toBe(true);
  },
);
it("refuses higher priority shadowing in the deployed commit", async () => {
  // A later wildcard rule shadows every covered directory while syncs.yml stays with @owner.
  const text = "* @owner\n*/ @attacker\n";
  for (const revision of [BASE_SHA, SHA])
    host.replies.set(`/contents/.github/CODEOWNERS?ref=${revision}`, {
      body: {
        type: "file",
        encoding: "base64",
        content: Buffer.from(text).toString("base64"),
      },
    });
  expect(
    (
      await inspect({
        ...host.deployment,
        ownership_digest: createHash("sha256").update(text).digest("hex"),
      })
    ).verified,
  ).toBe(false);
});
it.each([
  { enforce_admins: { enabled: false } },
  { allow_force_pushes: { enabled: true } },
  { allow_deletions: { enabled: true } },
  ...["users", "teams", "apps"].map((kind) => ({
    required_pull_request_reviews: {
      require_code_owner_reviews: true,
      dismiss_stale_reviews: true,
      required_approving_review_count: 1,
      bypass_pull_request_allowances: {
        users: [],
        teams: [],
        apps: [],
        [kind]: [{}],
      },
    },
  })),
  {
    required_pull_request_reviews: {
      require_code_owner_reviews: false,
      dismiss_stale_reviews: true,
      required_approving_review_count: 1,
      bypass_pull_request_allowances: { users: [], teams: [], apps: [] },
    },
  },
  {
    required_pull_request_reviews: {
      require_code_owner_reviews: true,
      dismiss_stale_reviews: false,
      required_approving_review_count: 1,
      bypass_pull_request_allowances: { users: [], teams: [], apps: [] },
    },
  },
  { required_status_checks: { strict: false, contexts: [], checks: [] } },
  { required_status_checks: null },
])("refuses bypass or stale approval configuration %j", async (change) => {
  const path = "/branches/main/protection";
  const original = host.replies.get(path)?.body;
  if (!original || typeof original !== "object")
    throw new Error("Missing protection fixture");
  host.replies.set(path, { body: { ...original, ...change } });
  expect((await inspect()).verified).toBe(false);
});
it.each([
  { truncated: true },
  {
    tree: [{ path: "jobs/link", mode: "120000", type: "blob", sha: BASE_SHA }],
  },
])("refuses incomplete or linked trees %j", async (change) => {
  host.replies.set(`/git/trees/${"e".repeat(40)}?recursive=1`, {
    body: { sha: "e".repeat(40), truncated: false, tree: [], ...change },
  });
  expect((await inspect()).verified).toBe(false);
});
it.each([
  ["symlink at jobs", { path: "jobs", mode: "120000", type: "blob" }],
  ["submodule at .github", { path: ".github", mode: "160000", type: "commit" }],
  ["file at pages", { path: "pages", mode: "100644", type: "blob" }],
  [
    "directory at shell.yml",
    { path: "shell.yml", mode: "040000", type: "tree" },
  ],
])("refuses a non-regular entry at %s", async (_label, entry) => {
  const tree = [
    { ...entry, sha: BASE_SHA },
    { path: "syncs.yml", mode: "100644", type: "blob", sha: "d".repeat(40) },
  ];
  host.replies.set(`/git/trees/${"e".repeat(40)}?recursive=1`, {
    body: { sha: "e".repeat(40), truncated: false, tree },
  });
  expect((await inspect()).verified).toBe(false);
});
it.each([
  { path: "pages", mode: "100644", type: "blob" },
  { path: "shell.yml", mode: "040000", type: "tree" },
])(
  "refuses invalid definition root types in the reviewed base: $path",
  async (entry) => {
    host.replies.set(`/git/trees/${"f".repeat(40)}?recursive=1`, {
      body: {
        sha: "f".repeat(40),
        truncated: false,
        tree: [
          { ...entry, sha: BASE_SHA },
          {
            path: "syncs.yml",
            mode: "100644",
            type: "blob",
            sha: "d".repeat(40),
          },
        ],
      },
    });
    expect((await inspect()).verified).toBe(false);
  },
);
it("refuses a missing host credential without making host requests", async () => {
  expect(
    (await inspectSyncReview(host.deployment, undefined, transport())).verified,
  ).toBe(false);
  expect(host.requests).toEqual([]);
});

it("refuses classic tokens identified by x-oauth-scopes", async () => {
  host.replies.set("/branches/main", {
    body: { protected: true, commit: { sha: SHA } },
    headers: { "x-oauth-scopes": "repo" },
  });
  expect((await inspect()).verified).toBe(false);
});

it("refuses a metadata response larger than the 8 MiB review limit", async () => {
  host.replies.set("/branches/main", {
    body: {
      protected: true,
      commit: { sha: SHA },
      extra: "x".repeat(8 * 1024 * 1024),
    },
  });
  expect((await inspect()).verified).toBe(false);
});

it("refuses a symlink on a covered path", async () => {
  const tree = [
    { path: "jobs/link", mode: "120000", type: "blob", sha: BASE_SHA },
  ];
  host.replies.set(`/git/trees/${"e".repeat(40)}?recursive=1`, {
    body: { sha: "e".repeat(40), truncated: false, tree },
  });
  expect((await inspect()).verified).toBe(false);
});

it("allows a symlink outside covered paths", async () => {
  const tree = [
    { path: "README.md", mode: "120000", type: "blob", sha: BASE_SHA },
    { path: "syncs.yml", mode: "100644", type: "blob", sha: "d".repeat(40) },
  ];
  for (const sha of ["e".repeat(40), "f".repeat(40)])
    host.replies.set(`/git/trees/${sha}?recursive=1`, {
      body: { sha, truncated: false, tree },
    });
  expect(
    (
      await inspect({
        ...host.deployment,
        definition_digest: definitionDigest(tree),
      })
    ).verified,
  ).toBe(true);
});

const PATHS_WITHOUT_APPS = [
  ...definitionPaths.files.filter((path) => path !== "styles.css"),
  ...definitionPaths.directories
    .filter((path) => !["apps", "handlers", "layouts", "shell"].includes(path))
    .map((path) => `${path}/`),
  ".github/CODEOWNERS",
  "CODEOWNERS",
  "docs/CODEOWNERS",
]
  .map((path) => `/${path} @owner\n`)
  .join("");
const TIP_TREE = "e".repeat(40);
const PARENT_TREE = "f".repeat(40);
const blob = (path: string) => ({
  path,
  mode: "100644",
  type: "blob",
  sha: "d".repeat(40),
});
/** The same CODEOWNERS on both sides, and a folder in the trees named by `held`. */
function inspectFolder(
  owners: string,
  held: string[],
  entry: { path: string; mode: string; type: string; sha: string },
) {
  owned(BASE_SHA, owners);
  owned(SHA, owners);
  const treeOf = (sha: string) =>
    held.includes(sha) ? [blob("syncs.yml"), entry] : [blob("syncs.yml")];
  for (const sha of [TIP_TREE, PARENT_TREE])
    host.replies.set(`/git/trees/${sha}?recursive=1`, {
      body: { sha, truncated: false, tree: treeOf(sha) },
    });
  return inspect({
    ...host.deployment,
    ownership_digest: createHash("sha256").update(owners).digest("hex"),
    definition_digest: definitionDigest(treeOf(TIP_TREE)),
  });
}

it("asks no owner for apps, handlers, layouts, shell and styles.css that no reviewed commit holds", async () => {
  expect(definitionPaths.owners_when_present).toEqual([
    "apps",
    "handlers",
    "layouts",
    "shell",
    "styles.css",
  ]);
  expect(
    (await inspectFolder(PATHS_WITHOUT_APPS, [], blob("unused"))).verified,
  ).toBe(true);
});

it.each(
  ["apps", "handlers", "layouts", "shell"].flatMap((folder) => [
    { folder, side: "merged", held: [TIP_TREE] },
    { folder, side: "parent", held: [PARENT_TREE] },
    { folder, side: "both", held: [TIP_TREE, PARENT_TREE] },
  ]),
)(
  "refuses $folder without an owner when the $side tree holds it",
  async ({ folder, held }) => {
    const entry = blob(`${folder}/note.md`);
    expect(
      (await inspectFolder(PATHS_WITHOUT_APPS, held, entry)).verified,
    ).toBe(false);
    const stranger = `${PATHS_WITHOUT_APPS}/${folder}/ @attacker\n`;
    expect((await inspectFolder(stranger, held, entry)).verified).toBe(false);
    const own = `${PATHS_WITHOUT_APPS}/${folder}/ @owner\n`;
    expect((await inspectFolder(own, held, entry)).verified).toBe(true);
  },
);

it("refuses styles.css without an owner when either tree holds it", async () => {
  const entry = blob("styles.css");
  for (const held of [[TIP_TREE], [PARENT_TREE], [TIP_TREE, PARENT_TREE]]) {
    const verified = async (line: string) =>
      (await inspectFolder(`${PATHS_WITHOUT_APPS}${line}`, held, entry))
        .verified;
    expect(await verified("")).toBe(false);
    expect(await verified("/styles.css @attacker\n")).toBe(false);
    expect(await verified("/styles.css @owner\n")).toBe(true);
  }
  // Another file whose name begins the same is not the stylesheet.
  expect(
    (await inspectFolder(PATHS_WITHOUT_APPS, [TIP_TREE], blob("styles.css.md")))
      .verified,
  ).toBe(true);
});

it.each(["apps", "handlers", "layouts", "shell", "styles.css"])(
  "refuses a link or a submodule in the parent tree at %s",
  async (path) => {
    for (const [mode, type] of [
      ["120000", "blob"],
      ["160000", "commit"],
    ] as const)
      expect(
        (
          await inspectFolder(PATHS_WITHOUT_APPS, [PARENT_TREE], {
            path,
            mode,
            type,
            sha: BASE_SHA,
          })
        ).verified,
      ).toBe(false);
  },
);

it("refuses every other path without an owner, whether or not it is in a tree", async () => {
  const lines = PATHS_WITHOUT_APPS.trimEnd().split("\n");
  for (const line of lines) {
    const others = lines.filter((each) => each !== line).join("\n") + "\n";
    expect(
      (await inspectFolder(others, [], blob("unused"))).verified,
      line,
    ).toBe(false);
  }
});

it("refuses a submodule at a CODEOWNERS location", async () => {
  const tree = [
    {
      path: ".github/CODEOWNERS",
      mode: "160000",
      type: "commit",
      sha: BASE_SHA,
    },
    { path: "syncs.yml", mode: "100644", type: "blob", sha: "d".repeat(40) },
  ];
  host.replies.set(`/git/trees/${"e".repeat(40)}?recursive=1`, {
    body: { sha: "e".repeat(40), truncated: false, tree },
  });
  expect((await inspect()).verified).toBe(false);
});

it("allows a submodule outside covered paths", async () => {
  const tree = [
    { path: "examples/archive", mode: "160000", type: "commit", sha: BASE_SHA },
    { path: "syncs.yml", mode: "100644", type: "blob", sha: "d".repeat(40) },
  ];
  for (const sha of ["e".repeat(40), "f".repeat(40)])
    host.replies.set(`/git/trees/${sha}?recursive=1`, {
      body: { sha, truncated: false, tree },
    });
  expect(
    (
      await inspect({
        ...host.deployment,
        definition_digest: definitionDigest(tree),
      })
    ).verified,
  ).toBe(true);
});

it("refuses a sync owner absent from protected-base owners", async () => {
  host.replies.set(`/contents/.github/CODEOWNERS?ref=${BASE_SHA}`, {
    body: {
      type: "file",
      encoding: "base64",
      content: Buffer.from("* @different-owner\n").toString("base64"),
    },
  });
  expect((await inspect()).verified).toBe(false);
});

it("refuses a deployed sync owner not in protected-base CODEOWNERS", async () => {
  expect(
    (
      await inspect({
        ...host.deployment,
        sync_owners: ["@attacker"],
      })
    ).verified,
  ).toBe(false);
});

it("refuses a squash merge with one parent", async () => {
  host.replies.set(`/git/commits/${SHA}`, {
    body: {
      sha: SHA,
      tree: { sha: "e".repeat(40) },
      parents: [{ sha: BASE_SHA }],
    },
  });
  expect((await inspect()).verified).toBe(false);
});

it("refuses a merge with more than two parents", async () => {
  host.replies.set(`/git/commits/${SHA}`, {
    body: {
      sha: SHA,
      tree: { sha: "e".repeat(40) },
      parents: [{ sha: BASE_SHA }, { sha: HEAD_SHA }, { sha: "9".repeat(40) }],
    },
  });
  expect((await inspect()).verified).toBe(false);
});

it("refuses a deployment ownership digest that differs from the candidate", async () => {
  expect(
    (
      await inspect({
        ...host.deployment,
        ownership_digest: "0".repeat(64),
      })
    ).verified,
  ).toBe(false);
});

it("refuses an ownership file with a byte order mark", async () => {
  const text = "\uFEFF* @owner\n";
  for (const revision of [BASE_SHA, SHA])
    host.replies.set(`/contents/.github/CODEOWNERS?ref=${revision}`, {
      body: {
        type: "file",
        encoding: "base64",
        content: Buffer.from(text).toString("base64"),
      },
    });
  expect((await inspect()).verified).toBe(false);
});

it("refuses a PR whose base repository differs from the deployment repository", async () => {
  const original = host.replies.get("/pulls/1")?.body;
  if (!original || typeof original !== "object")
    throw new Error("Missing pull request fixture");
  const pull = original as {
    base: { ref: string; repo: { full_name: string } };
  };
  host.replies.set("/pulls/1", {
    body: {
      ...original,
      base: { ...pull.base, repo: { full_name: "attacker/repository" } },
    },
  });
  expect((await inspect()).verified).toBe(false);
});

it("refuses a PR whose merge commit SHA differs from the deployment", async () => {
  const original = host.replies.get("/pulls/1")?.body;
  if (!original || typeof original !== "object")
    throw new Error("Missing pull request fixture");
  host.replies.set("/pulls/1", {
    body: { ...original, merge_commit_sha: BASE_SHA },
  });
  expect((await inspect()).verified).toBe(false);
});

it("refuses a review page that could be incomplete without a Link header", async () => {
  host.replies.set("/pulls/1/reviews?per_page=100", {
    body: [
      {
        id: 1,
        state: "APPROVED",
        commit_id: HEAD_SHA,
        user: { login: "owner" },
      },
      ...Array.from({ length: 99 }, (_, index) => ({
        id: index + 2,
        state: "COMMENTED",
        commit_id: HEAD_SHA,
        user: { login: `commenter-${String(index)}` },
      })),
    ],
  });
  expect((await inspect()).verified).toBe(false);
});

it("refuses branch protection that changes during inspection", async () => {
  const original = host.replies.get("/branches/main/protection")?.body;
  if (!original || typeof original !== "object")
    throw new Error("Missing branch protection fixture");
  let reads = 0;
  host.replies.set("/branches/main/protection", {
    body: () => {
      reads += 1;
      if (reads === 1) return original;
      const protection = original as {
        required_pull_request_reviews: {
          bypass_pull_request_allowances: { users: unknown[] };
        };
      };
      return {
        ...original,
        required_pull_request_reviews: {
          ...protection.required_pull_request_reviews,
          bypass_pull_request_allowances: {
            ...protection.required_pull_request_reviews
              .bypass_pull_request_allowances,
            users: [{ login: "attacker" }],
          },
        },
      };
    },
  });
  expect((await inspect()).verified).toBe(false);
});

it("refuses branch rules that appear during inspection", async () => {
  let reads = 0;
  host.replies.set("/rules/branches/main", {
    body: () => (reads++ === 0 ? [] : [{ type: "unknown" }]),
  });
  expect((await inspect()).verified).toBe(false);
});

it("refuses when the deployment branch moves during inspection", async () => {
  let reads = 0;
  host.replies.set("/branches/main", {
    body: () => ({
      protected: true,
      commit: { sha: reads++ === 0 ? BASE_SHA : SHA },
    }),
  });
  expect((await inspect()).verified).toBe(false);
});

it("refuses a commit response whose SHA differs from the requested deployment", async () => {
  const original = host.replies.get(`/git/commits/${SHA}`)?.body;
  if (!original || typeof original !== "object")
    throw new Error("Missing deployment commit fixture");
  host.replies.set(`/git/commits/${SHA}`, {
    body: { ...original, sha: "9".repeat(40) },
  });
  expect((await inspect()).verified).toBe(false);
});

it("refuses a base commit response whose SHA differs from the first parent", async () => {
  const original = host.replies.get(`/git/commits/${BASE_SHA}`)?.body;
  if (!original || typeof original !== "object")
    throw new Error("Missing base commit fixture");
  host.replies.set(`/git/commits/${BASE_SHA}`, {
    body: { ...original, sha: "9".repeat(40) },
  });
  expect((await inspect()).verified).toBe(false);
});

it("refuses a tree response whose SHA differs from the requested tree", async () => {
  const tree = [
    { path: "syncs.yml", mode: "100644", type: "blob", sha: "d".repeat(40) },
  ];
  host.replies.set(`/git/trees/${"e".repeat(40)}?recursive=1`, {
    body: { sha: "9".repeat(40), truncated: false, tree },
  });
  expect((await inspect()).verified).toBe(false);
});

it("refuses a directory tree entry with a non-directory mode", async () => {
  const tree = [
    { path: "jobs", mode: "100644", type: "tree", sha: BASE_SHA },
    { path: "syncs.yml", mode: "100644", type: "blob", sha: "d".repeat(40) },
  ];
  for (const sha of ["e".repeat(40), "f".repeat(40)])
    host.replies.set(`/git/trees/${sha}?recursive=1`, {
      body: { sha, truncated: false, tree },
    });
  expect((await inspect()).verified).toBe(false);
});

it("definitionDigest rejects non-regular covered blobs by itself", () => {
  expect(() =>
    definitionDigest([
      { path: "jobs/link", mode: "120000", type: "blob", sha: BASE_SHA },
    ]),
  ).toThrow();
});

it("refuses a configured approval count of zero", async () => {
  const path = "/branches/main/protection";
  const original = host.replies.get(path)?.body;
  if (!original || typeof original !== "object")
    throw new Error("Missing protection fixture");
  const reviews = original as {
    required_pull_request_reviews: { required_approving_review_count: number };
  };
  host.replies.set(path, {
    body: {
      ...original,
      required_pull_request_reviews: {
        ...reviews.required_pull_request_reviews,
        required_approving_review_count: 0,
      },
    },
  });
  expect((await inspect()).verified).toBe(false);
});

it("binds every protected-base owner approval to the PR head", async () => {
  const text = "* @owner @second\n";
  const ownershipDigest = createHash("sha256").update(text).digest("hex");
  for (const revision of [BASE_SHA, SHA])
    host.replies.set(`/contents/.github/CODEOWNERS?ref=${revision}`, {
      body: {
        type: "file",
        encoding: "base64",
        content: Buffer.from(text).toString("base64"),
      },
    });
  host.replies.set("/pulls/1/reviews?per_page=100", {
    body: [
      {
        id: 1,
        state: "APPROVED",
        commit_id: HEAD_SHA,
        user: { login: "owner" },
      },
      {
        id: 2,
        state: "APPROVED",
        commit_id: BASE_SHA,
        user: { login: "second" },
      },
    ],
  });
  host.replies.set("/collaborators/second/permission", {
    body: { permission: "write", user: { login: "second" } },
  });
  expect(
    (
      await inspect({
        ...host.deployment,
        ownership_digest: ownershipDigest,
      })
    ).verified,
  ).toBe(false);
});

it("refuses team owners whose membership is not verifiable", async () => {
  const text = "* @org/data\n";
  for (const revision of [BASE_SHA, SHA])
    host.replies.set(`/contents/.github/CODEOWNERS?ref=${revision}`, {
      body: {
        type: "file",
        encoding: "base64",
        content: Buffer.from(text).toString("base64"),
      },
    });
  host.replies.set("/pulls/1/reviews?per_page=100", {
    body: [
      {
        id: 1,
        state: "APPROVED",
        commit_id: HEAD_SHA,
        user: { login: "org/data" },
      },
    ],
  });
  host.replies.set("/collaborators/org%2Fdata/permission", {
    body: { permission: "write", user: { login: "org/data" } },
  });
  expect(
    (
      await inspect({
        ...host.deployment,
        ownership_digest: createHash("sha256").update(text).digest("hex"),
        sync_owners: ["@org/data"],
      })
    ).verified,
  ).toBe(false);
});

it("refuses paginated reviews signaled by Link", async () => {
  const reviews = host.replies.get("/pulls/1/reviews?per_page=100")?.body;
  host.replies.set("/pulls/1/reviews?per_page=100", {
    body: reviews,
    headers: { link: '<https://api.github.com/page=2>; rel="next"' },
  });
  expect((await inspect()).verified).toBe(false);
});

it("refuses an associated pull request that is not merged", async () => {
  const original = host.replies.get("/pulls/1")?.body;
  if (!original || typeof original !== "object")
    throw new Error("Missing pull request fixture");
  host.replies.set("/pulls/1", { body: { ...original, merged: false } });
  expect((await inspect()).verified).toBe(false);
});

it("refuses multiple associated pull requests", async () => {
  host.replies.set(`/commits/${SHA}/pulls?per_page=100`, {
    body: [{ number: 1 }, { number: 2 }],
  });
  expect((await inspect()).verified).toBe(false);
});

it("refuses a non-owner changes-requested review", async () => {
  host.replies.set("/pulls/1/reviews?per_page=100", {
    body: [
      {
        id: 1,
        state: "APPROVED",
        commit_id: HEAD_SHA,
        user: { login: "owner" },
      },
      {
        id: 2,
        state: "CHANGES_REQUESTED",
        commit_id: HEAD_SHA,
        user: { login: "someone" },
      },
    ],
  });
  expect((await inspect()).verified).toBe(false);
});

it("refuses approval by the pull request author", async () => {
  const original = host.replies.get("/pulls/1")?.body;
  if (!original || typeof original !== "object")
    throw new Error("Missing pull request fixture");
  host.replies.set("/pulls/1", {
    body: { ...original, user: { login: "owner" } },
  });
  expect((await inspect()).verified).toBe(false);
});

it("refuses a PR head different from the second merge parent", async () => {
  const original = host.replies.get("/pulls/1")?.body;
  if (!original || typeof original !== "object")
    throw new Error("Missing pull request fixture");
  host.replies.set("/pulls/1", {
    body: { ...original, head: { sha: "9".repeat(40) } },
  });
  expect((await inspect()).verified).toBe(false);
});

it.each([
  ["a tree other than the reviewed head's", HEAD_SHA, "9".repeat(40)],
  [
    "a reviewed head read back under another SHA",
    "9".repeat(40),
    "e".repeat(40),
  ],
])("refuses a merge commit with %s", async (_label, sha, tree) => {
  host.replies.set(`/git/commits/${HEAD_SHA}`, {
    body: { sha, tree: { sha: tree }, parents: [{ sha: BASE_SHA }] },
  });
  expect((await inspect()).verified).toBe(false);
  expect(
    host.requests.some(
      (request) => request.path === `/git/commits/${HEAD_SHA}`,
    ),
  ).toBe(true);
});

it("refuses a pull request merged into a different base branch", async () => {
  const original = host.replies.get("/pulls/1")?.body;
  if (!original || typeof original !== "object")
    throw new Error("Missing pull request fixture");
  host.replies.set("/pulls/1", {
    body: {
      ...original,
      base: { ref: "staging", repo: { full_name: "example/repository" } },
    },
  });
  expect((await inspect()).verified).toBe(false);
});

it("refuses when the deployment branch tip moves during inspection", async () => {
  let reads = 0;
  host.replies.set("/branches/main", {
    body: () => ({
      protected: true,
      commit: { sha: reads++ === 0 ? SHA : "9".repeat(40) },
    }),
  });
  expect((await inspect()).verified).toBe(false);
});

it("refuses when configured approval count exceeds the eligible owners", async () => {
  const original = host.replies.get("/branches/main/protection")?.body;
  if (!original || typeof original !== "object")
    throw new Error("Missing branch protection fixture");
  const reviews = original as Record<string, unknown>;
  const required = reviews.required_pull_request_reviews as Record<
    string,
    unknown
  >;
  host.replies.set("/branches/main/protection", {
    body: {
      ...reviews,
      required_pull_request_reviews: {
        ...required,
        required_approving_review_count: 2,
      },
    },
  });
  expect((await inspect()).verified).toBe(false);
});

it("accepts a project-sized tree within the review-specific response cap", async () => {
  const tree = Array.from({ length: 18000 }, (_, index) => ({
    path: `jobs/job_${String(index).padStart(5, "0")}.py`,
    mode: "100644",
    type: "blob",
    sha: "d".repeat(40),
  }));
  for (const sha of ["e".repeat(40), "f".repeat(40)])
    host.replies.set(`/git/trees/${sha}?recursive=1`, {
      body: { sha, truncated: false, tree },
    });
  expect(
    Buffer.byteLength(
      JSON.stringify({ sha: "e".repeat(40), truncated: false, tree }),
    ),
  ).toBeGreaterThanOrEqual(1_799_192);
  const deployment = {
    ...host.deployment,
    definition_digest: definitionDigest(tree),
  };
  expect((await inspect(deployment)).verified).toBe(true);
});
it.each(["DISMISSED", "CHANGES_REQUESTED"])(
  "refuses an approval superseded by %s",
  async (state) => {
    host.replies.set("/pulls/1/reviews?per_page=100", {
      body: [
        {
          id: 1,
          state: "APPROVED",
          commit_id: HEAD_SHA,
          user: { login: "owner" },
        },
        { id: 2, state, commit_id: HEAD_SHA, user: { login: "owner" } },
      ],
    });
    expect((await inspect()).verified).toBe(false);
  },
);

const ACTIVATION = "1".repeat(40);
const DELEGATED = "2".repeat(40);
const EVIL = "3".repeat(40);
function owned(revision: string, text: string) {
  host.replies.set(`/contents/.github/CODEOWNERS?ref=${revision}`, {
    body: {
      type: "file",
      encoding: "base64",
      content: Buffer.from(text).toString("base64"),
    },
  });
  for (const path of ["CODEOWNERS", "docs/CODEOWNERS"])
    host.replies.set(`/contents/${path}?ref=${revision}`, {
      status: 404,
      body: {},
    });
}
function commit(sha: string, parents: string[]) {
  host.replies.set(`/git/commits/${sha}`, {
    body: {
      sha,
      tree: { sha: "f".repeat(40) },
      parents: parents.map((parent) => ({ sha: parent })),
    },
  });
  owned(sha, "* @owner\n");
}
function merge(sha: string, parent: string, number: number, approver: string) {
  const head = (number + 4096).toString(16).padStart(40, "0");
  commit(sha, [parent, head]);
  host.replies.set(`/git/commits/${head}`, {
    body: { sha: head, tree: { sha: "f".repeat(40) }, parents: [] },
  });
  host.replies.set(`/commits/${sha}/pulls?per_page=100`, {
    body: [{ number }],
  });
  host.replies.set(`/pulls/${String(number)}`, {
    body: {
      merged: true,
      merge_commit_sha: sha,
      user: { login: "author" },
      base: { ref: "main", repo: { full_name: host.deployment.repository } },
      head: { sha: head },
    },
  });
  host.replies.set(`/pulls/${String(number)}/reviews?per_page=100`, {
    body: [
      { id: 1, state: "APPROVED", commit_id: head, user: { login: approver } },
    ],
  });
}
const anchored = (activation_sha: string | undefined) =>
  inspect({ ...host.deployment, activation_sha });

it("verifies a chain of two clean merges back to the activation", async () => {
  merge(BASE_SHA, ACTIVATION, 2, "owner");
  commit(ACTIVATION, []);
  expect(await anchored(ACTIVATION)).toMatchObject({ verified: true });
  for (const path of [
    "/pulls/2/reviews?per_page=100",
    `/contents/.github/CODEOWNERS?ref=${ACTIVATION}`,
  ])
    expect(host.requests.some((request) => request.path === path)).toBe(true);
});

it("refuses a data-owner-approved delegation, its use and a later revert", async () => {
  const delegation = "* @owner\n/jobs/ @x\n";
  merge(BASE_SHA, EVIL, 4, "owner");
  merge(EVIL, DELEGATED, 3, "x");
  owned(EVIL, delegation);
  merge(DELEGATED, ACTIVATION, 2, "owner");
  owned(DELEGATED, delegation);
  commit(ACTIVATION, []);
  expect(await anchored(ACTIVATION)).toEqual({
    verified: false,
    code: "sync.review_unverified",
  });
});

it("refuses a mid-walk CODEOWNERS change that keeps the same owners", async () => {
  const MID = "4".repeat(40);
  merge(BASE_SHA, MID, 2, "owner");
  merge(MID, ACTIVATION, 3, "owner");
  owned(MID, "* @owner\n/jobs/ @owner\n");
  commit(ACTIVATION, []);
  expect((await anchored(ACTIVATION)).verified).toBe(false);
  expect(
    host.requests.some(
      (request) => request.path === `/contents/.github/CODEOWNERS?ref=${MID}`,
    ),
  ).toBe(true);
});

it("refuses a direct push made while protection was off", async () => {
  commit(BASE_SHA, [ACTIVATION]);
  commit(ACTIVATION, []);
  expect((await anchored(ACTIVATION)).verified).toBe(false);
});

it.each([undefined, "", "not-a-sha", "A".repeat(40)])(
  "refuses a missing or malformed activation %j before any host request",
  async (activation) => {
    expect((await anchored(activation)).verified).toBe(false);
    expect(host.requests).toEqual([]);
  },
);

it("refuses an activation reached only through a second parent", async () => {
  expect((await anchored(HEAD_SHA)).verified).toBe(false);
});

it("verifies the longest allowed walk and refuses one merge beyond it", async () => {
  const chain = Array.from({ length: MAX_REVIEWED_MERGES }, (_, index) =>
    (index + 16).toString(16).padStart(40, "0"),
  );
  let child = BASE_SHA;
  for (const [index, sha] of chain.entries()) {
    merge(child, sha, index + 2, "owner");
    child = sha;
  }
  commit(child, []);
  expect((await anchored(chain.at(-2))).verified).toBe(true);
  // Eleven fixed reads, one owner permission and nine reads per merge: the decision's budget.
  expect(host.requests).toHaveLength(12 + 9 * MAX_REVIEWED_MERGES);
  expect((await anchored(chain.at(-1))).verified).toBe(false);
});

it("keeps git objects across refreshes and rereads every mutable fact", async () => {
  const cache = createReviewObjectCache();
  const refresh = (objects = cache) =>
    inspectSyncReview(host.deployment, "synthetic", transport(), objects);
  expect((await refresh()).verified).toBe(true);
  host.requests.length = 0;
  expect((await refresh()).verified).toBe(true);
  // Six tip, protection and ruleset reads, one permission and three reads per merge.
  expect(host.requests.map((request) => request.path).sort()).toEqual(
    [
      "/branches/main",
      "/branches/main",
      "/branches/main/protection",
      "/branches/main/protection",
      "/collaborators/owner/permission",
      `/commits/${SHA}/pulls?per_page=100`,
      "/pulls/1",
      "/pulls/1/reviews?per_page=100",
      "/rules/branches/main",
      "/rules/branches/main",
    ].sort(),
  );
  // The bound holds any one object here but not a whole walk, so the oldest leave first.
  const bounded = createReviewObjectCache(400);
  await refresh(bounded);
  host.requests.length = 0;
  expect((await refresh(bounded)).verified).toBe(true);
  expect(host.requests).toHaveLength(12 + 9);
  host.replies.set("/pulls/1/reviews?per_page=100", { body: [] });
  expect((await refresh()).verified).toBe(false);
});
