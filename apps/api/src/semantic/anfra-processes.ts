/**
 * anfra compiles one query at a time in each process: the anfra-node it
 * starts runs one worker (ANFRA_NODE_ENV_ANFRA_WORKERS=1 in the project's
 * anfra image). So a host runs several anfra processes: replicas of the one
 * anfra service, which Docker's DNS answers with one address each. The api sends each query to the process
 * with the fewest of its queries in flight. Only the address changes: the
 * scheme, port, path and the operation allowlist stay ANFRA_URL's
 * (AGENTS.md rule 4), and anfra serving on every interface checks no Host.
 */

/** How often the service name is resolved again, for replicas that came or went. */
export const ANFRA_RESOLVE_MS = 5_000;
/** How long a process that refused a connection is passed over. */
export const ANFRA_DOWN_MS = 5_000;

/** A query's hold on one process; release it once the answer is read. */
export type AnfraLease = {
  /** ANFRA_URL with this process's address. */
  readonly url: URL;
  /** The process's address, or ANFRA_URL's host when there is one process. */
  readonly address: string;
  /** Passes this process over for a while: it refused the connection. */
  down(): void;
  release(): void;
};

export type AnfraProcesses = {
  /**
   * The process with the fewest queries in flight, taking turns among equals,
   * passing over one that recently refused a connection unless all did.
   * `address` asks for that process while it is still served.
   */
  take(address?: string, except?: string): AnfraLease;
  /** Every process's address, resolved again if the last answer is old. */
  addresses(): Promise<readonly string[]>;
  /** How many processes the last answer named. */
  count(): number;
};

type Entry = { inFlight: number; downUntil: number };

export function createAnfraProcesses(
  base: URL,
  deps: {
    /** Every address the host name answers with: Docker's DNS, one a replica. */
    resolve: (host: string) => Promise<readonly string[]>;
    now?: () => number;
    resolveMs?: number;
  },
): AnfraProcesses {
  const now = deps.now ?? Date.now;
  const resolveMs = deps.resolveMs ?? ANFRA_RESOLVE_MS;
  const { resolve } = deps;
  const host = base.hostname;
  // An address or localhost names one process: nothing to resolve.
  const fixed = isAddress(host) || host === "localhost";
  const entries = new Map<string, Entry>([[host, fresh()]]);
  let order: string[] = [host];
  let resolved = fixed;
  let resolvedAt = 0;
  let resolving: Promise<void> | undefined;
  let turn = 0;

  const refresh = (): Promise<void> => {
    if (fixed) return Promise.resolve();
    resolving ??= resolve(host)
      .then(
        (found) => {
          const next = [...new Set(found)].sort();
          if (next.length === 0) return;
          for (const address of next)
            if (!entries.has(address)) entries.set(address, fresh());
          for (const address of entries.keys())
            if (!next.includes(address) && address !== host)
              entries.delete(address);
          order = next;
          resolved = true;
        },
        () => {
          // Keep the last answer: a resolver blip is not a lost replica.
        },
      )
      .finally(() => {
        resolvedAt = now();
        resolving = undefined;
      });
    return resolving;
  };
  const due = () => !fixed && now() - resolvedAt >= resolveMs;

  return {
    take(address, except) {
      if (due()) void refresh();
      const at = now();
      const up = order.filter(
        (each) => each !== except && (entries.get(each)?.downUntil ?? 0) <= at,
      );
      const choices =
        up.length > 0 ? up : order.filter((each) => each !== except);
      const pool = choices.length > 0 ? choices : order;
      let pick =
        address !== undefined && pool.includes(address) ? address : undefined;
      if (pick === undefined) {
        const start = turn % pool.length;
        let least = Infinity;
        for (let step = 0; step < pool.length; step += 1) {
          const each = pool[(start + step) % pool.length] as string;
          const inFlight = entries.get(each)?.inFlight ?? 0;
          if (inFlight < least) {
            least = inFlight;
            pick = each;
          }
        }
        turn = (start + 1) % pool.length;
      }
      const chosen = pick ?? host;
      const entry = entries.get(chosen) ?? fresh();
      entry.inFlight += 1;
      let held = true;
      return {
        url: withAddress(base, chosen),
        address: chosen,
        down() {
          entry.downUntil = now() + ANFRA_DOWN_MS;
          resolvedAt = 0;
        },
        release() {
          if (!held) return;
          held = false;
          entry.inFlight -= 1;
        },
      };
    },
    async addresses() {
      if (!resolved || due()) await refresh();
      return [...order];
    },
    count: () => order.length,
  };
}

function fresh(): Entry {
  return { inFlight: 0, downUntil: 0 };
}

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/u;

/** An IPv4 address, or an IPv6 one, bracketed as a URL holds it or not. */
function isAddress(host: string): boolean {
  return IPV4.test(host) || host.includes(":");
}

/** ANFRA_URL with another host, an IPv6 address in brackets. */
export function withAddress(base: URL, address: string): URL {
  const url = new URL(base);
  url.hostname =
    address.includes(":") && !address.startsWith("[")
      ? `[${address}]`
      : address;
  return url;
}
