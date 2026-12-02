import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

/**
 * Where the api build bakes it, root's and mode 0644: the project's jobs image
 * writes it from dbt's parse and access/domains.yml
 * (docs/specs/2026-11-29-access-by-domain.md, decision 5). A change is a new
 * image; nothing the jobs lane writes at runtime reaches it.
 */
export const MODEL_DOMAINS_FILE = "catalog/model_domains.json";

/** A domain name as access/domains.yml declares it. */
const DOMAIN = /^[a-z][a-z0-9_]{0,62}$/u;

const document = z
  .object({
    version: z.literal(1),
    domains: z.record(
      z.string().regex(DOMAIN),
      z.object({ restricted: z.boolean() }).strict(),
    ),
    nodes: z.record(z.string().min(1), z.array(z.string().regex(DOMAIN))),
  })
  .strict();

export type ModelDomains = {
  /** Each declared domain and whether it is restricted. */
  domains: ReadonlyMap<string, { restricted: boolean }>;
  /** Each mapped dbt node or raw table and its restricted domains. */
  nodes: ReadonlyMap<string, readonly string[]>;
};

/**
 * The declared domains and every node's restricted domains, read once at start.
 * A missing or malformed file, or a node naming a domain that is not declared
 * restricted, stops the api: without it no dataset can be decided.
 */
export function loadModelDomains(projectRoot: string): ModelDomains {
  const path = join(projectRoot, MODEL_DOMAINS_FILE);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (cause) {
    throw new Error(
      `${path} cannot be read: the api build writes it in the project's jobs image; rebuild the image with mb build`,
      { cause },
    );
  }
  let parsed: z.infer<typeof document>;
  try {
    parsed = document.parse(JSON.parse(text));
  } catch (cause) {
    throw new Error(
      `${path} is not a valid model domains map: {"version": 1, "domains": {...}, "nodes": {...}}; rebuild the image with mb build`,
      { cause },
    );
  }
  const domains = new Map(
    Object.entries(parsed.domains).map(([name, entry]) => [
      name,
      { restricted: entry.restricted },
    ]),
  );
  for (const [node, restricted] of Object.entries(parsed.nodes)) {
    const unknown = restricted.find(
      (name) => domains.get(name)?.restricted !== true,
    );
    if (unknown !== undefined)
      throw new Error(
        `${path}: node ${node} names ${unknown}, which is not a declared restricted domain; rebuild the image with mb build`,
      );
  }
  return {
    domains,
    nodes: new Map(Object.entries(parsed.nodes)),
  };
}
