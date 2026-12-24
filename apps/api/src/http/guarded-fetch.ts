import { Resolver } from "node:dns/promises";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { checkServerIdentity, connect as connectTls } from "node:tls";
import { Agent, type buildConnector, fetch } from "undici";
import { GuardedFetchError } from "./guarded-fetch-error.js";

export {
  GuardedFetchError,
  type GuardedFetchFailure,
} from "./guarded-fetch-error.js";

export type GuardedFetchInit = {
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
};
export type VettedAddress = { address: string; family: 4 | 6 };
export type GuardedFetchOptions = {
  lookup?: LookupFunction;
  ca?: string | Buffer;
  maxBytes?: number;
  /**
   * The deadline of the whole request. Every caller keeps 5 s but the one that
   * waits for a model's answer (docs/specs/2026-12-23-ask-in-search.md,
   * decision 9). Connecting has 5 s whatever this is.
   */
  timeoutMs?: number;
  dial?: (
    vetted: VettedAddress,
    port: number,
  ) => { host: string; port: number };
};

export const GUARDED_FETCH_LIMITS = {
  timeoutMs: 5000,
  maxBytes: 65536,
} as const;
const { timeoutMs, maxBytes } = GUARDED_FETCH_LIMITS;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_TIMEOUT_MS = 30_000;

/** IANA's special-purpose IPv4 ranges that are not globally reachable, and more. */
const REFUSED_IPV4: [network: string, prefix: number][] = [
  ["0.0.0.0", 8], // this network; 0.0.0.0 reaches this host
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // CGNAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // 6to4 relay anycast
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, and broadcast
];
const REFUSED_V4 = new BlockList();
/** Only global unicast, and NAT64, which is judged by the IPv4 address it carries. */
const ALLOWED_V6 = new BlockList();
ALLOWED_V6.addSubnet("2000::", 3, "ipv6");
ALLOWED_V6.addSubnet("64:ff9b::", 96, "ipv6");
const REFUSED_V6 = new BlockList();
REFUSED_V6.addSubnet("2001::", 23, "ipv6"); // IETF protocol assignments, Teredo
REFUSED_V6.addSubnet("2001:db8::", 32, "ipv6"); // documentation
REFUSED_V6.addSubnet("2002::", 16, "ipv6"); // 6to4
REFUSED_V6.addSubnet("3fff::", 20, "ipv6"); // documentation
for (const [network, prefix] of REFUSED_IPV4) {
  REFUSED_V4.addSubnet(network, prefix, "ipv4");
  REFUSED_V6.addSubnet(`64:ff9b::${network}`, 96 + prefix, "ipv6");
}

function isPublic(address: string, family: 4 | 6): boolean {
  if (family === 4) return !REFUSED_V4.check(address, "ipv4");
  return (
    ALLOWED_V6.check(address, "ipv6") && !REFUSED_V6.check(address, "ipv6")
  );
}

function lookupAll(hostname: string, lookup: LookupFunction) {
  return new Promise<string[]>((resolve, reject) => {
    lookup(hostname, { all: true }, (error, answer) => {
      if (error !== null) {
        reject(
          new GuardedFetchError("network", `cannot resolve ${hostname}`, error),
        );
      } else if (typeof answer === "string") {
        resolve([answer]);
      } else {
        resolve(answer.map((entry) => entry.address));
      }
    });
  });
}

/** Asks DNS directly, so the deadline can cancel the queries. */
async function resolveAll(hostname: string, deadline: AbortSignal) {
  const resolver = new Resolver({ timeout: timeoutMs, tries: 1 });
  deadline.addEventListener("abort", () => {
    resolver.cancel();
  });
  const answers = await Promise.allSettled([
    resolver.resolve4(hostname),
    resolver.resolve6(hostname),
  ]);
  const addresses = answers.flatMap((answer) =>
    answer.status === "fulfilled" ? answer.value : [],
  );
  const [first] = answers;
  if (addresses.length === 0 && first.status === "rejected") {
    const message = `cannot resolve ${hostname}`;
    throw new GuardedFetchError("network", message, first.reason);
  }
  return addresses;
}

/** RFC 6761: localhost and every name under it is this host, whatever DNS says. */
function isLocalhostName(hostname: string): boolean {
  const name = hostname.toLowerCase().replace(/\.$/, "");
  return name === "localhost" || name.endsWith(".localhost");
}

/** The address a connection to hostname uses. Every answer must be public. */
async function vet(hostname: string, resolve: () => Promise<string[]>) {
  if (isLocalhostName(hostname)) {
    throw new GuardedFetchError(
      "address",
      `${hostname} is not a public address`,
    );
  }
  const addresses = isIP(hostname) === 0 ? await resolve() : [hostname];
  const vetted: VettedAddress[] = [];
  for (const address of addresses) {
    const family = isIP(address);
    if ((family !== 4 && family !== 6) || !isPublic(address, family)) {
      const message = `${hostname} is not a public address`;
      throw new GuardedFetchError("address", message, undefined, address);
    }
    vetted.push({ address, family });
  }
  const [first] = vetted;
  if (first === undefined) {
    throw new GuardedFetchError("network", `${hostname} has no address`);
  }
  return first;
}

/**
 * Resolves the host once, vets the answer and connects to that address, so no
 * second lookup can swap in another. `dial` only changes where the socket goes:
 * the certificate is checked against the URL's hostname, which is also the SNI.
 * At the deadline the queries are cancelled and the socket destroyed.
 */
function connector(options: GuardedFetchOptions): buildConnector.connector {
  return (target, callback) => {
    const hostname = target.hostname.replace(/^\[(.*)\]$/, "$1");
    const deadline = new AbortController();
    let settled = false;
    const settle: buildConnector.Callback = (...result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      callback(...result);
    };
    const fail = (error: unknown) => {
      deadline.abort();
      settle(error instanceof Error ? error : new Error(String(error)), null);
    };
    const timer = setTimeout(() => {
      fail(new GuardedFetchError("timeout", `${hostname} took over 5 s`));
    }, timeoutMs);
    const resolve = () =>
      options.lookup === undefined
        ? resolveAll(hostname, deadline.signal)
        : lookupAll(hostname, options.lookup);
    // A throw in the handler is caught too, so every failure reaches undici.
    vet(hostname, resolve)
      .then((vetted) => {
        if (settled) return;
        const { host, port } = options.dial?.(vetted, 443) ?? {
          host: vetted.address,
          port: 443,
        };
        if (isIP(host) === 0) {
          throw new GuardedFetchError("address", "dial must answer an address");
        }
        const socket = connectTls({
          host,
          port,
          // RFC 6066 allows no IP address as the server name.
          servername: isIP(hostname) === 0 ? hostname : undefined,
          ca: options.ca,
          rejectUnauthorized: true,
          ALPNProtocols: ["http/1.1"],
          checkServerIdentity: (_host, certificate) =>
            checkServerIdentity(hostname, certificate),
        });
        deadline.signal.addEventListener("abort", () => socket.destroy());
        socket.once("error", fail).once("secureConnect", () => {
          socket.off("error", fail);
          settle(null, socket);
        });
      })
      .catch(fail);
  };
}

function guardedCause(error: unknown): GuardedFetchError | undefined {
  for (let current = error; current instanceof Error; current = current.cause) {
    if (current instanceof GuardedFetchError) return current;
  }
  return undefined;
}

async function readLimited(
  body: ReadableStream<Uint8Array> | null,
  status: number,
  limit: number,
) {
  if (body === null) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.byteLength;
    if (size > limit)
      throw new GuardedFetchError(
        "too_large",
        limit === maxBytes ? "over 64 KiB" : `over ${String(limit)} bytes`,
        undefined,
        undefined,
        status,
      );
    chunks.push(chunk);
  }
  return size === 0 ? null : Buffer.concat(chunks);
}

/** The body comes back decoded, so the headers that described the encoded one go. */
const ENCODING_HEADERS = new Set(["content-encoding", "content-length"]);

/**
 * A fetch for URLs someone else chose: `https` on port 443 only, public
 * addresses only (checked after DNS resolution, on the address the connection
 * then uses), 5 s for the whole request, 64 KiB for the decoded body, and a
 * redirect is an error. The response comes back with its body already read.
 *
 * `lookup`, `ca` and `dial` exist for tests and for a local CA. The address
 * policy has no override: `dial` runs only on an address that passed it.
 */
function createFetcher(options: GuardedFetchOptions) {
  const responseLimit = options.maxBytes ?? maxBytes;
  if (
    !Number.isSafeInteger(responseLimit) ||
    responseLimit < 1 ||
    responseLimit > MAX_RESPONSE_BYTES
  )
    throw new RangeError(
      "maxBytes must be a positive safe integer up to 8 MiB",
    );
  const deadlineMs = options.timeoutMs ?? timeoutMs;
  if (
    !Number.isSafeInteger(deadlineMs) ||
    deadlineMs < 1 ||
    deadlineMs > MAX_TIMEOUT_MS
  )
    throw new RangeError("timeoutMs must be a positive integer up to 30 s");
  const dispatcher = new Agent({
    connect: connector(options),
    maxOrigins: 64,
    keepAliveTimeout: 1000,
    keepAliveMaxTimeout: 1000,
  });
  return async (url: string | URL, init: GuardedFetchInit = {}) => {
    const target = URL.parse(String(url));
    if (target === null) throw new GuardedFetchError("scheme", "not a URL");
    if (target.protocol !== "https:") {
      throw new GuardedFetchError("scheme", `${target.protocol} is not https:`);
    }
    if (target.port !== "") {
      throw new GuardedFetchError("address", `${target.host} is not port 443`);
    }
    const timeout = AbortSignal.timeout(deadlineMs);
    const signals =
      init.signal === undefined ? [timeout] : [timeout, init.signal];
    const signal = AbortSignal.any(signals);
    try {
      const request = {
        ...init,
        signal,
        dispatcher,
        redirect: "manual" as const,
      };
      const response = await fetch(target, request);
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        throw new GuardedFetchError("redirect", "redirects are not followed");
      }
      const { status, statusText } = response;
      if (Number(response.headers.get("content-length")) > responseLimit) {
        await response.body?.cancel();
        throw new GuardedFetchError(
          "too_large",
          responseLimit === maxBytes
            ? "over 64 KiB"
            : `over ${String(responseLimit)} bytes`,
          undefined,
          undefined,
          status,
        );
      }
      const headers = [...response.headers].filter(
        ([name]) => !ENCODING_HEADERS.has(name),
      );
      const body = await readLimited(response.body, status, responseLimit);
      return new Response(body, { status, statusText, headers });
    } catch (error) {
      const guarded = guardedCause(error);
      if (guarded !== undefined) throw guarded;
      if (init.signal?.aborted === true) throw init.signal.reason;
      const host = target.host;
      if (timeout.aborted) {
        throw new GuardedFetchError(
          "timeout",
          `${host} took over ${String(deadlineMs / 1000)} s`,
          error,
        );
      }
      throw new GuardedFetchError("network", `${host} did not answer`, error);
    }
  };
}

export function createGuardedFetch(options: GuardedFetchOptions = {}) {
  return createFetcher(options);
}

/** Uses the standard address and redirect policy with a bounded larger body. */
export function createGuardedFetchWithMaxBytes(maxBytes: number) {
  return createFetcher({ maxBytes });
}

export const guardedFetch = createGuardedFetch();

export const USAGE_KINDS = [
  "usage_cpu",
  "usage_memory",
  "usage_total",
  "usage_size",
  "usage_disk",
] as const;
const MONITORING_QUERIES = {
  usage_cpu:
    'sum by (service) (metrics_book_container_cpu_percent) / scalar(count(node_cpu_seconds_total{mode="idle"}))',
  usage_memory: "sum by (service) (metrics_book_container_memory_bytes)",
  usage_total: "max(node_memory_MemTotal_bytes)",
  usage_size: 'max(node_filesystem_size_bytes{mountpoint="/data"})',
  usage_disk:
    'max(node_filesystem_size_bytes{mountpoint="/data"} - node_filesystem_avail_bytes)',
  // The fixed observation label keeps `or` from merging timestamps with byte samples.
  filesystem:
    'max by (__name__,instance,device,mountpoint,fstype) ({__name__=~"node_filesystem_(size|avail)_bytes",mountpoint=~"/|/data",fstype!~"tmpfs|squashfs"}) or on (instance,device,mountpoint,fstype,observation) label_replace(label_replace(min by (instance,device,mountpoint,fstype) (timestamp(node_filesystem_size_bytes{mountpoint=~"/|/data",fstype!~"tmpfs|squashfs"})),"__name__","node_filesystem_size_observed_timestamp_seconds","",""),"observation","size_timestamp","","") or on (instance,device,mountpoint,fstype,observation) label_replace(label_replace(min by (instance,device,mountpoint,fstype) (timestamp(node_filesystem_avail_bytes{mountpoint=~"/|/data",fstype!~"tmpfs|squashfs"})),"__name__","node_filesystem_avail_observed_timestamp_seconds","",""),"observation","avail_timestamp","","")',
  images:
    'max by (__name__,instance,service) ({__name__=~"metrics_book_(images_logical_bytes|host_inventory_timestamp_seconds|host_inventory_failed|host_suid_dumpable|host_core_handler|container_start_time_seconds)"}) or on (instance,service,observation) label_replace(label_replace(changes(metrics_book_container_start_time_seconds[15m]),"__name__","metrics_book_container_restarts","service",".*"),"observation","restarts","","") or on (instance,service,observation) label_replace(label_replace(min by (instance,service) (metrics_book_container_healthy),"__name__","metrics_book_container_healthy","",""),"observation","health","","") or on (instance,service,observation) label_replace(label_replace(min by (instance,service) (timestamp(metrics_book_container_healthy)),"__name__","metrics_book_container_health_observed_timestamp_seconds","",""),"observation","health_timestamp","","")',
  disk_history:
    'max by (instance,device,mountpoint,fstype) (node_filesystem_size_bytes{mountpoint=~"/|/data",fstype!~"tmpfs|squashfs"} - node_filesystem_avail_bytes)',
  job_deadlines:
    'max by (__name__,job) ({__name__=~"job_(last_success|next_deadline|schedule_observed)_timestamp_seconds"})',
} as const;
export type UsageKind = (typeof USAGE_KINDS)[number];
export type UsageRange = "24h" | "7d" | "31d";
export type MonitoringKind = Exclude<
  keyof typeof MONITORING_QUERIES,
  UsageKind
>;
export const USAGE_MATRIX_KINDS = [
  "usage_cpu",
  "usage_memory",
  "usage_disk",
] as const satisfies readonly UsageKind[];

/** Only startup configuration selects the HTTP(S) origin; callers select a closed kind. */
export function createMonitoringFetch(
  origin: URL,
  password = process.env.VICTORIAMETRICS_PASSWORD,
) {
  if (
    !["http:", "https:"].includes(origin.protocol) ||
    origin.username ||
    origin.password ||
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash
  )
    throw new GuardedFetchError(
      "scheme",
      "Monitoring requires an HTTP origin.",
    );
  if (
    !["victoriametrics", "localhost", "127.0.0.1", "[::1]"].includes(
      origin.hostname,
    )
  )
    throw new GuardedFetchError(
      "host",
      "Monitoring hosts must be victoriametrics, localhost, 127.0.0.1 or [::1].",
    );
  const fixedOrigin = origin.origin;
  const rangedUsageKinds: readonly (MonitoringKind | UsageKind)[] =
    USAGE_MATRIX_KINDS;
  return async (
    kind: MonitoringKind | UsageKind,
    range: UsageRange = "24h",
  ): Promise<unknown> => {
    if (!Object.hasOwn(MONITORING_QUERIES, kind))
      throw new GuardedFetchError("address", "Unknown monitoring observation.");
    if (!["24h", "7d", "31d"].includes(range))
      throw new GuardedFetchError("address", "Unknown monitoring range.");
    const usage = kind.startsWith("usage_");
    const ranged = kind === "disk_history" || rangedUsageKinds.includes(kind);
    const target = new URL(
      ranged ? "/api/v1/query_range" : "/api/v1/query",
      fixedOrigin,
    );
    target.searchParams.set("query", MONITORING_QUERIES[kind]);
    if (ranged) {
      const end = Math.floor(Date.now() / 1000);
      const days =
        kind === "disk_history"
          ? 7
          : kind === "usage_disk"
            ? 31
            : { "24h": 1, "7d": 7, "31d": 31 }[range];
      target.searchParams.set("start", String(end - days * 86400));
      target.searchParams.set("end", String(end));
      target.searchParams.set(
        "step",
        kind === "disk_history" || kind === "usage_disk"
          ? "86400"
          : range === "31d"
            ? "10800"
            : "3600",
      );
    }
    // An explicit direct agent never inherits a proxy or another fetcher's dispatcher.
    const dispatcher = new Agent({ connect: { timeout: 2000 } });
    const signal = AbortSignal.timeout(usage ? 5000 : 2000);
    try {
      const response = await fetch(target, {
        dispatcher,
        signal,
        redirect: "manual",
        headers:
          password === undefined
            ? {}
            : {
                Authorization: `Basic ${Buffer.from(`metrics_book:${password}`).toString("base64")}`,
              },
      });
      if (response.status >= 300 && response.status < 400)
        throw new GuardedFetchError(
          "redirect",
          "Monitoring redirects are refused.",
        );
      if (!response.ok)
        throw new GuardedFetchError(
          "network",
          "Monitoring did not answer successfully.",
        );
      const body = await readLimited(response.body, response.status, 1048576);
      const decoded: unknown = JSON.parse(body?.toString("utf8") ?? "");
      return decoded;
    } catch (error) {
      if (error instanceof GuardedFetchError) throw error;
      throw new GuardedFetchError(
        error instanceof SyntaxError
          ? "invalid"
          : signal.aborted
            ? "timeout"
            : "network",
        "Monitoring observation failed.",
        error,
      );
    } finally {
      await dispatcher.destroy();
    }
  };
}
