import definitionPaths from "./definition-paths.json" with { type: "json" };
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  definitionDigest,
  definitionRootValid,
  Unverified,
} from "./definition-digest.js";
import {
  createGuardedFetchWithMaxBytes,
  GuardedFetchError,
} from "../http/guarded-fetch.js";
import type { SyncBinding } from "../db/sync-grants.js";

export type ReviewDeployment = SyncBinding & {
  host: string;
  enabled: boolean;
  sync_owners: string[];
  /** A person records it in operator configuration, never in the verified tree. */
  activation_sha: string | undefined;
};
/** Bounds GitHub requests per refresh; docs/decisions/reverse_etl.md gives the arithmetic. */
export const MAX_REVIEWED_MERGES = 6;
export type ReviewInspection =
  | { verified: true; binding: SyncBinding }
  | { verified: false; code: "sync.review_unverified" };
const SHA = z.string().regex(/^[0-9a-f]{40}$/);
const repository = z
  .string()
  .regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/);
const LOCATIONS = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"];
const PATHS = [
  ...definitionPaths.files,
  ...definitionPaths.directories.map((path) => `${path}/`),
  ...LOCATIONS,
];
// Required only when the folder is in a commit under review; every other path always is.
const WHEN_PRESENT = definitionPaths.owners_when_present.map((path) =>
  definitionPaths.files.includes(path) ? path : `${path}/`,
);
const treeEntry = z.object({
  path: z.string(),
  mode: z.string(),
  type: z.string(),
  sha: SHA,
});
export type ReviewTreeEntry = z.infer<typeof treeEntry>;
const covered = (path: string) =>
  PATHS.some(
    (prefix) =>
      path === prefix || (prefix.endsWith("/") && path.startsWith(prefix)),
  );
const requireProof = (condition: boolean) => {
  if (!condition) throw new Unverified();
};
const unverified = { verified: false, code: "sync.review_unverified" } as const;
const reviewFetch = createGuardedFetchWithMaxBytes(8 * 1024 * 1024);

/**
 * Commits, trees and contents at a commit SHA never change, so one verifier keeps
 * them across refreshes. Past the bound the oldest entries leave first.
 */
export function createReviewObjectCache(maxCharacters = 16 * 1024 * 1024) {
  const entries = new Map<string, { value: unknown; size: number }>();
  let total = 0;
  return {
    read: (key: string) => entries.get(key),
    write(key: string, value: unknown) {
      const size = key.length + JSON.stringify(value).length;
      if (size > maxCharacters || entries.has(key)) return;
      entries.set(key, { value, size });
      total += size;
      for (const [oldest, entry] of entries) {
        if (total <= maxCharacters) break;
        entries.delete(oldest);
        total -= entry.size;
      }
    },
  };
}
export type ReviewObjectCache = ReturnType<typeof createReviewObjectCache>;

/** GitHub.com only. Unsupported protection, pagination and merge strategies refuse. */
export async function inspectSyncReview(
  deployment: ReviewDeployment,
  token: string | undefined,
  transport = reviewFetch,
  cache?: ReviewObjectCache,
): Promise<ReviewInspection> {
  try {
    requireProof(
      deployment.enabled && deployment.host === "github" && Boolean(token),
    );
    const name = repository.parse(deployment.repository);
    requireProof(
      name.split("/").every((part) => part !== "." && part !== ".."),
    );
    const sha = SHA.parse(deployment.git_sha);
    const activation = SHA.parse(deployment.activation_sha);
    requireProof(
      /^[A-Za-z0-9_./-]{1,255}$/.test(deployment.branch) &&
        !deployment.branch.includes(".."),
    );
    const root = `https://api.github.com/repos/${name}`;
    const branch = encodeURIComponent(deployment.branch);
    const get = async (path: string, absent = false): Promise<unknown> => {
      const response = await transport(root + path, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token ?? ""}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2026-03-10",
        },
      });
      if (absent && response.status === 404) return null;
      requireProof(
        response.ok &&
          !response.headers.has("link") &&
          !response.headers.has("x-oauth-scopes"),
      );
      return response.json();
    };
    // Only paths addressed by a commit, tree or ref SHA come through here; a value is kept once it parses.
    async function object<T extends z.ZodType>(
      path: string,
      schema: T,
      absent = false,
    ): Promise<z.output<T>> {
      const hit = cache?.read(root + path);
      const value = hit ? hit.value : await get(path, absent);
      const parsed = schema.parse(value);
      if (!hit) cache?.write(root + path, value);
      return parsed;
    }
    const current = z
      .object({ protected: z.literal(true), commit: z.object({ sha: SHA }) })
      .parse(await get(`/branches/${branch}`));
    requireProof(current.commit.sha === sha);
    const none = z.array(z.unknown()).length(0);
    // Rulesets can add bypass paths not represented by classic branch protection.
    none.parse(await get(`/rules/branches/${branch}`));
    const protection = z.object({
      enforce_admins: z.object({ enabled: z.literal(true) }),
      allow_force_pushes: z.object({ enabled: z.literal(false) }),
      allow_deletions: z.object({ enabled: z.literal(false) }),
      // Up-to-date heads make an honest merge commit's tree equal its reviewed head's.
      required_status_checks: z.object({ strict: z.literal(true) }),
      required_pull_request_reviews: z.object({
        require_code_owner_reviews: z.literal(true),
        dismiss_stale_reviews: z.literal(true),
        required_approving_review_count: z.number().int().min(1),
        bypass_pull_request_allowances: z.object({
          users: none,
          teams: none,
          apps: none,
        }),
      }),
    });
    const checkedProtection = protection.parse(
      await get(`/branches/${branch}/protection`),
    );
    async function ownership(revision: string) {
      const files = await Promise.all(
        LOCATIONS.map(async (path) => {
          const file = await object(
            `/contents/${path}?ref=${revision}`,
            z
              .object({
                type: z.literal("file"),
                encoding: z.literal("base64"),
                content: z.string().max(90000),
              })
              .nullable(),
            true,
          );
          if (file === null) return null;
          const bytes = Buffer.from(file.content, "base64");
          const text = new TextDecoder("utf-8", {
            fatal: true,
            ignoreBOM: true,
          }).decode(bytes);
          requireProof(!text.startsWith("\uFEFF"));
          return {
            text,
            digest: createHash("sha256").update(bytes).digest("hex"),
          };
        }),
      );
      const effective = files.find((file) => file !== null);
      if (!effective) throw new Unverified();
      return { ...effective, rules: ownershipRules(effective.text) };
    }
    async function revision(revisionSha: string) {
      const commit = await object(
        `/git/commits/${revisionSha}`,
        z.object({
          sha: SHA,
          tree: z.object({ sha: SHA }),
          parents: z.array(z.object({ sha: SHA })),
        }),
      );
      requireProof(commit.sha === revisionSha);
      const tree = await object(
        `/git/trees/${commit.tree.sha}?recursive=1`,
        z.object({
          sha: SHA,
          truncated: z.literal(false),
          tree: z.array(treeEntry),
        }),
      );
      requireProof(
        tree.sha === commit.tree.sha &&
          tree.tree.every((entry) => {
            if (!definitionRootValid(entry)) return false;
            if (entry.type === "tree") return entry.mode === "040000";
            const guardedPath =
              covered(entry.path) ||
              LOCATIONS.includes(entry.path) ||
              PATHS.some(
                (path) =>
                  path.replace(/\/$/, "") === entry.path ||
                  path.startsWith(`${entry.path}/`),
              );
            if (!guardedPath) return true;
            return (
              entry.type === "blob" && ["100644", "100755"].includes(entry.mode)
            );
          }),
      );
      return { commit, tree: tree.tree, ...(await ownership(revisionSha)) };
    }
    const tip = await revision(sha);
    requireProof(
      tip.digest === deployment.ownership_digest &&
        definitionDigest(tip.tree) === deployment.definition_digest,
    );
    // Walk first parents back to the recorded activation; each merge on the way gets the full review proof.
    let candidate = tip;
    let reached = false;
    for (
      let merges = 1;
      merges <= MAX_REVIEWED_MERGES && !reached;
      merges += 1
    ) {
      const merged = candidate.commit.sha;
      const [parent, head, ...extra] = candidate.commit.parents;
      if (!parent || !head || extra.length > 0) throw new Unverified();
      const [associated] = z
        .array(z.object({ number: z.number().int().positive() }))
        .length(1)
        .parse(await get(`/commits/${merged}/pulls?per_page=100`));
      if (!associated) throw new Unverified();
      const pr = `/pulls/${String(associated.number)}`;
      const pull = z
        .object({
          merged: z.literal(true),
          merge_commit_sha: SHA,
          user: z.object({ login: z.string() }),
          base: z.object({
            ref: z.string(),
            repo: z.object({ full_name: z.string() }),
          }),
          head: z.object({ sha: SHA }),
        })
        .parse(await get(pr));
      requireProof(
        pull.merge_commit_sha === merged &&
          pull.head.sha === head.sha &&
          pull.base.ref === deployment.branch &&
          pull.base.repo.full_name === name,
      );
      // An admin-pushed merge of an approved head can carry any tree; the reviewed head's tree must match.
      const reviewed = await object(
        `/git/commits/${head.sha}`,
        z.object({ sha: SHA, tree: z.object({ sha: SHA }) }),
      );
      requireProof(
        reviewed.sha === head.sha &&
          reviewed.tree.sha === candidate.commit.tree.sha,
      );
      const base = await revision(parent.sha);
      // A delegation, its revert or a new owner set changes these bytes and needs a new activation.
      requireProof(base.digest === candidate.digest);
      const trusted = ownersFor(base.rules, "syncs.yml");
      requireProof(trusted.length > 0);
      requireProof(
        deployment.sync_owners.length > 0 &&
          deployment.sync_owners.every((owner) =>
            trusted.includes(owner.toLowerCase()),
          ),
      );
      requireCoverage(base.rules, trusted, [...base.tree, ...candidate.tree]);
      const reviews = z
        .array(
          z.object({
            id: z.number().int(),
            state: z.string(),
            commit_id: SHA,
            user: z.object({ login: z.string() }),
          }),
        )
        .max(99)
        .parse(await get(`${pr}/reviews?per_page=100`));
      const latest = new Map<string, (typeof reviews)[number]>();
      for (const review of reviews.sort((a, b) => a.id - b.id))
        if (review.state !== "COMMENTED" && review.state !== "PENDING")
          latest.set(review.user.login.toLowerCase(), review);
      requireProof(
        ![...latest.values()].some(
          (review) => review.state === "CHANGES_REQUESTED",
        ),
      );
      requireProof(
        [...latest.values()].filter(
          (review) =>
            review.state === "APPROVED" && review.commit_id === head.sha,
        ).length >=
          checkedProtection.required_pull_request_reviews
            .required_approving_review_count,
      );
      for (const owner of trusted) {
        // Team membership needs organization visibility beyond the approved repository read token.
        requireProof(!owner.includes("/"));
        const login = owner.slice(1);
        const review = latest.get(login);
        requireProof(
          login !== pull.user.login.toLowerCase() &&
            review?.state === "APPROVED" &&
            review.commit_id === head.sha,
        );
        // Owners are identical along the walk, so their current permission is read once.
        if (merges > 1) continue;
        const permission = z
          .object({
            permission: z.enum(["write", "maintain", "admin"]),
            user: z.object({ login: z.string() }),
          })
          .parse(
            await get(`/collaborators/${encodeURIComponent(login)}/permission`),
          );
        requireProof(permission.user.login.toLowerCase() === login);
      }
      reached = parent.sha === activation;
      candidate = base;
    }
    requireProof(reached);
    // Re-read the mutable deployment tip and protection after collecting immutable evidence.
    requireProof(
      z
        .object({ commit: z.object({ sha: SHA }) })
        .parse(await get(`/branches/${branch}`)).commit.sha === sha,
    );
    requireProof(
      JSON.stringify(
        protection.parse(await get(`/branches/${branch}/protection`)),
      ) === JSON.stringify(checkedProtection),
    );
    none.parse(await get(`/rules/branches/${branch}`));
    return { verified: true, binding: { ...deployment } };
  } catch (error) {
    if (
      error instanceof Unverified ||
      error instanceof z.ZodError ||
      error instanceof GuardedFetchError ||
      error instanceof SyntaxError ||
      error instanceof TypeError
    )
      return unverified;
    throw error;
  }
}
type OwnershipRule = { pattern: string; expression: RegExp; owners: string[] };
function ownershipRules(text: string): OwnershipRule[] {
  return text
    .replaceAll("\r\n", "\n")
    .split("\n")
    .flatMap((line) => {
      requireProof(!/[^\S \t]|[\x00-\x08\x0b-\x1f\x7f]/.test(line));
      const fields = line
        .split(/(^|\s)#/, 1)[0]
        ?.trim()
        .split(/\s+/);
      const pattern = fields?.shift();
      if (!pattern) return [];
      const owners = fields ?? [];
      requireProof(
        owners.every((owner) =>
          /^@[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*(?:\/[A-Za-z0-9_][A-Za-z0-9_-]*)?$/.test(
            owner,
          ),
        ),
      );
      const parts = pattern.replace(/^\//, "").split("/");
      if (parts.at(-1) === "") parts[parts.length - 1] = "**";
      requireProof(
        pattern !== "/" &&
          pattern.length <= 512 &&
          !/[!\[\]\\#]/.test(pattern) &&
          parts.slice(0, -1).filter((part) => part === "**").length <= 1 &&
          parts.every(
            (part) =>
              part !== "" &&
              part !== "." &&
              part !== ".." &&
              (part === "**" || part.split("*").length <= 2),
          ),
      );
      let expression =
        pattern.startsWith("/") || parts.length > 1 ? "" : "(?:[^/]+/)*";
      if (
        !pattern.startsWith("/") &&
        pattern.endsWith("/") &&
        parts.length === 2
      )
        expression = "(?:[^/]+/)*";
      for (const [index, part] of parts.entries()) {
        const last = index === parts.length - 1;
        if (part === "**") expression += last ? ".*" : "(?:[^/]+/)*";
        else {
          expression +=
            part === "*"
              ? "[^/]+"
              : part
                  .replace(/[.+^${}()|[\]\\]/g, "\\$&")
                  .replaceAll("*", "[^/]*")
                  .replaceAll("?", "[^/]");
          if (!last) expression += "/";
          else if (part !== "*") expression += "(?:/.*)?";
        }
      }
      return [
        {
          pattern,
          owners: owners.map((owner) => owner.toLowerCase()),
          expression: new RegExp(`^${expression}$`),
        },
      ];
    });
}
const ownersFor = (rules: OwnershipRule[], path: string) =>
  rules.findLast((rule) => rule.expression.test(path))?.owners ?? [];
function requireCoverage(
  rules: OwnershipRule[],
  trusted: string[],
  entries: ReviewTreeEntry[],
) {
  for (const path of PATHS) {
    if (
      WHEN_PRESENT.includes(path) &&
      !entries.some((entry) =>
        `${entry.path}/`.startsWith(`${path.replace(/\/$/, "")}/`),
      )
    )
      continue;
    const name = path.replace(/\/$/, "");
    let candidates = rules
      .filter((rule) => rule.expression.test(name))
      .slice(-1);
    if (path.endsWith("/")) {
      const blanket = rules.findLastIndex(
        (rule) =>
          ["*", "**"].includes(rule.pattern) ||
          rule.expression.test(name + "/"),
      );
      requireProof(blanket >= 0);
      candidates = rules
        .slice(blanket)
        .filter((rule) => mayIntersect(rule.pattern, name));
    }
    requireProof(
      candidates.length > 0 &&
        candidates.every(
          (rule) =>
            rule.owners.length > 0 &&
            rule.owners.every((owner) => trusted.includes(owner)),
        ),
    );
  }
}

function mayIntersect(pattern: string, directory: string): boolean {
  const parts = pattern.replace(/^\//, "").replace(/\/$/, "").split("/");
  if (!pattern.startsWith("/") && parts.length === 1) return true;
  const literal = [];
  for (const part of parts) {
    if (/[*?]/.test(part)) break;
    literal.push(part);
  }
  const prefix = literal.join("/");
  return (
    !prefix ||
    prefix === directory ||
    prefix.startsWith(directory + "/") ||
    directory.startsWith(prefix + "/")
  );
}
