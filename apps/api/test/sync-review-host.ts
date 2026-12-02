import { createServer } from "node:https";
import { createHash } from "node:crypto";
import { generateCertificate } from "./certificate.js";
import type { GuardedFetchOptions } from "../src/http/guarded-fetch.js";
import type { ReviewDeployment } from "../src/services/sync-review.js";
import { definitionDigest } from "../src/services/definition-digest.js";

export const SHA = "a".repeat(40);
export const BASE_SHA = "b".repeat(40);
export const HEAD_SHA = "c".repeat(40);
// listen is the address a container reaches through host-gateway, from
// testkit_host_address, when the review host serves a container.
export async function reviewHost(listen = "127.0.0.1") {
  const certificate = generateCertificate(["api.github.com"]);
  const requests: { method: string | undefined; path: string }[] = [];
  const ownership = "* @owner\n";
  const tree = [
    { path: "syncs.yml", mode: "100644", type: "blob", sha: "d".repeat(40) },
  ];
  const deployment: ReviewDeployment = {
    repository: "example/repository",
    branch: "main",
    git_sha: SHA,
    definition_digest: definitionDigest(tree),
    ownership_digest: createHash("sha256").update(ownership).digest("hex"),
    host: "github",
    enabled: true,
    sync_owners: ["@owner"],
    activation_sha: BASE_SHA,
  };
  const replies = new Map<
    string,
    { status?: number; body: unknown; headers?: Record<string, string> }
  >();
  function reset() {
    requests.length = 0;
    replies.clear();
    const put = (path: string, body: unknown) => replies.set(path, { body });
    put("/branches/main", { protected: true, commit: { sha: SHA } });
    put("/branches/main/protection", {
      enforce_admins: { enabled: true },
      allow_force_pushes: { enabled: false },
      allow_deletions: { enabled: false },
      required_status_checks: { strict: true, contexts: [], checks: [] },
      required_pull_request_reviews: {
        require_code_owner_reviews: true,
        dismiss_stale_reviews: true,
        required_approving_review_count: 1,
        bypass_pull_request_allowances: { users: [], teams: [], apps: [] },
      },
    });
    put("/rules/branches/main", []);
    put(`/git/commits/${SHA}`, {
      sha: SHA,
      tree: { sha: "e".repeat(40) },
      parents: [{ sha: BASE_SHA }, { sha: HEAD_SHA }],
    });
    put(`/git/commits/${HEAD_SHA}`, {
      sha: HEAD_SHA,
      tree: { sha: "e".repeat(40) },
      parents: [{ sha: BASE_SHA }],
    });
    put(`/commits/${SHA}/pulls?per_page=100`, [{ number: 1 }]);
    put("/pulls/1", {
      merged: true,
      merge_commit_sha: SHA,
      user: { login: "author" },
      base: { ref: "main", repo: { full_name: deployment.repository } },
      head: { sha: HEAD_SHA },
    });
    put("/pulls/1/reviews?per_page=100", [
      {
        id: 1,
        state: "APPROVED",
        commit_id: HEAD_SHA,
        user: { login: "owner" },
      },
    ]);
    put("/collaborators/owner/permission", {
      permission: "write",
      user: { login: "owner" },
    });
    put(`/git/commits/${BASE_SHA}`, {
      sha: BASE_SHA,
      tree: { sha: "f".repeat(40) },
      parents: [],
    });
    for (const sha of ["e".repeat(40), "f".repeat(40)])
      put(`/git/trees/${sha}?recursive=1`, { sha, truncated: false, tree });
    for (const revision of [BASE_SHA, SHA]) {
      for (const path of [
        ".github/CODEOWNERS",
        "CODEOWNERS",
        "docs/CODEOWNERS",
      ])
        replies.set(`/contents/${path}?ref=${revision}`, {
          status: path === ".github/CODEOWNERS" ? 200 : 404,
          body: {
            type: "file",
            encoding: "base64",
            content: Buffer.from(ownership).toString("base64"),
          },
        });
    }
  }
  const server = createServer(certificate, (request, response) => {
    const path = (request.url ?? "").replace("/repos/example/repository", "");
    requests.push({ method: request.method, path });
    const reply = replies.get(path);
    response.writeHead(reply?.status ?? (reply ? 200 : 404), {
      "content-type": "application/json",
      ...(reply?.headers ?? {}),
    });
    const body =
      typeof reply?.body === "function"
        ? (reply.body as () => unknown)()
        : (reply?.body ?? {});
    response.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, listen, resolve));
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("Missing HTTPS listener");
  const port = address.port;
  const fetchOptions: GuardedFetchOptions = {
    ca: certificate.cert,
    maxBytes: 8 * 1024 * 1024,
    lookup: (_hostname, _options, callback) => {
      callback(null, [{ address: "8.8.8.8", family: 4 }]);
    },
    dial: () => ({ host: listen, port }),
  };
  reset();
  return {
    deployment,
    requests,
    replies,
    reset,
    fetchOptions,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        }),
      );
    },
  };
}
