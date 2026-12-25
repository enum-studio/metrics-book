// The monthly cost of each case in src/data/cost-comparison.json, on one server and on each cloud
// warehouse. The docs page, the landing page's calculator and scripts/print-costs.ts all read these
// figures, so a price change is one edit to the data file.
import data from "../data/cost-comparison.json" with { type: "json" };

export interface Specs {
  cores: number;
  ram_gb: number;
  disk_gb: number;
}

export interface Price {
  vendor: string;
  item: string;
  amount: number;
  currency: string;
  unit: string;
  source_url: string;
  quote: string;
  setup?: number;
  includes_vat?: number;
  free_per_month?: number;
  specs?: Specs;
  capacity_gb?: number;
}

export interface Case {
  id: string;
  name: string;
  data_tb: number;
  dbt_hours_per_day: number;
  dbt_tib_scanned_per_day: number;
  /** Questions from agents, reports and people, each one a query on the warehouse. */
  queries_per_day: number;
  gib_scanned_per_query: number;
  /** How long a warehouse is busy with one query. */
  seconds_per_query: number;
  snowflake_size: "X-Small" | "Small" | "Medium" | "Large";
}

/** What one line of a bill pays for, so a page can group compute, storage and servers. */
export type LineKind = "compute" | "storage" | "server" | "setup" | "backup";

export interface Line {
  what: string;
  usd: number;
  kind: LineKind;
  source_url: string;
}

export interface Option {
  name: string;
  kind: "vm" | "warehouse";
  monthly_usd: number;
  lines: Line[];
  /** The machine a server option runs on, as its vendor lists it. */
  machine?: {
    vendor: string;
    item: string;
    specs: Specs;
    source_url: string;
    quote: string;
  };
}

/** What the stack needs from its server for a case, and why. */
export interface Need {
  threads: number;
  cores: number;
  ram_gb: number;
  disk_gb: number;
  /** DuckDB's files: the data, compressed. */
  stored_gb: number;
  /** What sets the thread count: the busiest hour, one question's answer time, or dbt's night. */
  threads_for: "busiest hour" | "answer time" | "dbt" | "minimum";
}

export interface CaseResult {
  case: Case;
  need: Need;
  options: Option[];
  cheapest_vm_usd: number;
}

const prices = new Map<string, Price>(Object.entries(data.prices));
const days = data.days_per_month;
const bytesPerGib = 1024 ** 3;
const sizing = data.server.sizing;
const snowflake = data.snowflake;

function price(id: string): Price {
  const found = prices.get(id);
  if (!found) throw new Error(`no price called ${id} in cost-comparison.json`);
  return found;
}

/** A price in USD per its unit, without VAT. */
function usd(id: string): number {
  const p = price(id);
  const exVat = p.amount / (1 + (p.includes_vat ?? 0));
  return p.currency === "EUR" ? exVat * data.fx.usd_per_eur : exVat;
}

function setupPerMonthUsd(id: string): number {
  const p = price(id);
  const setup = p.setup ?? 0;
  return (
    (setup / data.setup_fee_months) *
    (p.currency === "EUR" ? data.fx.usd_per_eur : 1)
  );
}

function line(
  what: string,
  usdAmount: number,
  kind: LineKind,
  id: string,
): Line {
  return { what, usd: usdAmount, kind, source_url: price(id).source_url };
}

function option(
  name: string,
  kind: Option["kind"],
  lines: Line[],
  machine?: Option["machine"],
): Option {
  return {
    name,
    kind,
    monthly_usd: lines.reduce((sum, l) => sum + l.usd, 0),
    lines,
    ...(machine ? { machine } : {}),
  };
}

const shortName = (p: Price) => p.item.split(":")[0] ?? p.item;

/** DuckDB's measured speed on a server: GiB a query is billed for, per thread-second. */
export const gibPerThreadSecond: number =
  (sizing.measured.gib_billed / sizing.measured.seconds) *
  sizing.server_thread_share;

/** How much disk DuckDB uses for each GB a warehouse bills as stored. */
export const storedShare: number =
  sizing.measured.stored_gb /
  ((sizing.measured.logical_gib * bytesPerGib) / 1e9);

/**
 * The server a case needs. Threads cover the busiest hour at the busy target, one question at the
 * answer time, and dbt's daily scan inside its night window. Memory is the stack's, DuckDB's per
 * thread (never more than the data itself), and the share of the data kept hot. Disk holds DuckDB's
 * files twice over.
 */
export function need(c: Case): Need {
  const threadSeconds = (gib: number) => gib / gibPerThreadSecond;
  const loads = {
    "busiest hour":
      (c.queries_per_day *
        data.demand.peak_hour_share *
        threadSeconds(c.gib_scanned_per_query)) /
      3600 /
      sizing.busy_target,
    "answer time":
      threadSeconds(c.gib_scanned_per_query) / sizing.answer_seconds,
    dbt:
      threadSeconds(c.dbt_tib_scanned_per_day * 1024) /
      (sizing.dbt_window_hours * 3600),
  } as const;
  const [top, load] = Object.entries(loads).reduce((a, b) =>
    b[1] > a[1] ? b : a,
  );
  const threads = Math.max(sizing.min_threads, Math.ceil(load));
  const stored = c.data_tb * 1000 * storedShare;
  const working = Math.min(
    threads * sizing.gb_per_thread,
    Math.max(stored, sizing.min_duckdb_ram_gb),
  );
  return {
    threads,
    cores: threads + sizing.stack_cores,
    ram_gb: sizing.stack_ram_gb + working + stored * sizing.cached_share,
    disk_gb: stored * sizing.disk_headroom + sizing.system_disk_gb,
    stored_gb: stored,
    threads_for:
      threads === Math.ceil(load) ? (top as Need["threads_for"]) : "minimum",
  };
}

function backupFor(storedGb: number): string {
  const box = data.server.backups.find(
    (id) => (price(id).capacity_gb ?? 0) >= storedGb,
  );
  if (!box)
    throw new Error(
      `no backup box in cost-comparison.json holds ${String(storedGb)} GB`,
    );
  return box;
}

/** The server `id` for need `n`, with any extra disk it needs, or nothing when it cannot hold it. */
function machine(id: string, n: Need): Option | undefined {
  const p = price(id);
  const specs = p.specs;
  if (!specs) throw new Error(`${id} in cost-comparison.json has no specs`);
  if (specs.cores < n.cores || specs.ram_gb < n.ram_gb) return undefined;
  const extra = data.server.extra_storage;
  const extraGb =
    specs.disk_gb >= n.disk_gb
      ? 0
      : p.vendor === extra.vendor
        ? Math.ceil(n.disk_gb - specs.disk_gb)
        : Infinity;
  if (extraGb > extra.max_gb) return undefined;

  const lines = [line(p.item, usd(id), "server", id)];
  const setup = setupPerMonthUsd(id);
  if (setup > 0)
    lines.push(
      line(
        `setup fee over ${String(data.setup_fee_months)} months`,
        setup,
        "setup",
        id,
      ),
    );
  if (extraGb > 0)
    lines.push(
      line(
        `${String(extraGb)} GB extra NVMe`,
        extraGb * usd(extra.price),
        "storage",
        extra.price,
      ),
    );
  const box = backupFor(n.stored_gb);
  lines.push(line(price(box).item, usd(box), "backup", box));
  return option(`${p.vendor} ${shortName(p)}`, "vm", lines, {
    vendor: p.vendor,
    item: p.item,
    specs: { ...specs, disk_gb: specs.disk_gb + extraGb },
    source_url: p.source_url,
    quote: p.quote,
  });
}

/** The cheapest server from each vendor that meets the need; none when no server in the list does. */
export function serversFor(n: Need): Option[] {
  const byVendor = new Map<string, Option>();
  for (const id of data.server.choices) {
    const o = machine(id, n);
    if (!o?.machine) continue;
    const best = byVendor.get(o.machine.vendor);
    if (!best || o.monthly_usd < best.monthly_usd)
      byVendor.set(o.machine.vendor, o);
  }
  return [...byVendor.values()].sort((x, y) => x.monthly_usd - y.monthly_usd);
}

/** The rest of the stack (api, anfra, Postgres, jobs) still needs a server when the data lives in a cloud warehouse. */
function stackServer(): Line {
  const server = price(data.stack_server);
  return line(
    `${server.vendor} ${shortName(server)} for the rest of the stack`,
    usd(data.stack_server),
    "server",
    data.stack_server,
  );
}

/** Building a case in BigQuery and asking on a server: what each half costs a month. */
export interface CloudBuild {
  case: Case;
  /** The cheapest server that answers the questions. dbt's night does not size it. */
  server: Option;
  /** What dbt and the copy to the server read in a month. */
  scanned_tib: number;
  bigquery_usd: number;
  monthly_usd: number;
  /** What sending the copy could add, if Google bills it: its price page leaves it open. */
  possible_network_usd: number;
  /** The same case with every question on BigQuery too. */
  all_on_bigquery_usd: number;
}

/**
 * BigQuery bills what dbt and the copy read, and the storage. The server keeps the disk of the
 * whole case, though it holds the finished tables alone, so its price is never too low here.
 */
export function builtInBigQuery(c: Case): CloudBuild {
  const server = serversFor(need({ ...c, dbt_tib_scanned_per_day: 0 })).at(0);
  if (!server)
    throw new Error(`no server in cost-comparison.json answers ${c.name}`);
  const tibPerDay =
    c.dbt_tib_scanned_per_day * (1 + data.cloud_build.copied_share_of_dbt);
  const cost = (tib: number) => {
    const [bigquery] = warehouses(c, 0, "asleep", tib);
    return bigquery.lines
      .filter((l) => l.kind !== "server")
      .reduce((sum, l) => sum + l.usd, 0);
  };
  const bigqueryUsd = cost(tibPerDay);
  return {
    case: c,
    server,
    scanned_tib: tibPerDay * days,
    bigquery_usd: bigqueryUsd,
    monthly_usd: server.monthly_usd + bigqueryUsd,
    possible_network_usd:
      c.dbt_tib_scanned_per_day *
      data.cloud_build.copied_share_of_dbt *
      data.cloud_build.sent_share_of_copied *
      1024 *
      days *
      usd("bigquery_read_network_gib"),
    all_on_bigquery_usd: cost(tibScannedPerDay(c)) + stackServer().usd,
  };
}

export function tibScannedPerDay(c: Case): number {
  return (
    c.dbt_tib_scanned_per_day +
    (c.queries_per_day * c.gib_scanned_per_query) / 1024
  );
}

/**
 * The hours a Snowflake warehouse is awake on a day of `c`. Questions arrive at random through the
 * working day, and after each one the warehouse stays up until it has been idle for its
 * auto-suspend time. With N questions in T seconds, each keeping it awake s seconds, it is up for
 * T(1 - e^(-Ns/T)). dbt's hours come on top, at night.
 */
export function snowflakeHours(c: Case): {
  awake: number;
  clusters: number;
  extra_cluster_hours: number;
} {
  const window = data.demand.active_hours_per_day * 3600;
  const perQuestion = snowflake.auto_suspend_seconds + c.seconds_per_query;
  const awake =
    (window * (1 - Math.exp((-c.queries_per_day * perQuestion) / window))) /
      3600 +
    c.dbt_hours_per_day;
  const atOnce =
    ((c.queries_per_day * data.demand.peak_hour_share) / 3600) *
    c.seconds_per_query;
  const clusters = Math.max(
    1,
    Math.ceil(atOnce / snowflake.max_concurrency_level),
  );
  return { awake, clusters, extra_cluster_hours: clusters - 1 };
}

/** BigQuery for `tibPerDay` scanned; Snowflake for `clusterHoursPerDay` at the case's size. */
function warehouses(
  c: Case,
  clusterHoursPerDay: number,
  hoursText: string,
  tibPerDay: number,
): Option[] {
  const scannedTib = tibPerDay * days;
  const billedTib = Math.max(
    0,
    scannedTib - (price("bigquery_on_demand_tib").free_per_month ?? 0),
  );
  const dataGib = (c.data_tb * 1000 ** 4) / bytesPerGib;
  const billedGib = Math.max(
    0,
    dataGib - (price("bigquery_storage_gib").free_per_month ?? 0),
  );
  const bigquery = option("BigQuery on-demand", "warehouse", [
    line(
      `${scannedTib.toFixed(0)} TiB scanned a month`,
      billedTib * usd("bigquery_on_demand_tib"),
      "compute",
      "bigquery_on_demand_tib",
    ),
    line(
      `${dataGib.toFixed(0)} GiB stored`,
      billedGib * usd("bigquery_storage_gib"),
      "storage",
      "bigquery_storage_gib",
    ),
    stackServer(),
  ]);

  const credits =
    data.snowflake_credits_per_hour[c.snowflake_size] *
    clusterHoursPerDay *
    days;
  const snowflakeOption = option("Snowflake Enterprise", "warehouse", [
    line(
      `${c.snowflake_size} warehouse, ${hoursText} (${credits.toFixed(0)} credits a month)`,
      credits * usd("snowflake_credit"),
      "compute",
      "snowflake_credit",
    ),
    line(
      `${String(c.data_tb)} TB stored`,
      c.data_tb * usd("snowflake_storage_tb"),
      "storage",
      "snowflake_storage_tb",
    ),
    stackServer(),
  ]);

  return [bigquery, snowflakeOption];
}

function result(c: Case, warehouseOptions: Option[]): CaseResult {
  const n = need(c);
  const vms = serversFor(n);
  if (vms.length === 0)
    throw new Error(
      `no server in cost-comparison.json has ${String(n.cores)} cores, ${n.ram_gb.toFixed(0)} GB RAM and ${n.disk_gb.toFixed(0)} GB disk`,
    );
  return {
    case: c,
    need: n,
    options: [...vms, ...warehouseOptions],
    cheapest_vm_usd: Math.min(...vms.map((vm) => vm.monthly_usd)),
  };
}

const hoursText = (h: number) => `${h.toFixed(1)} hours a day`;

export function compare(c: Case): CaseResult {
  const sf = snowflakeHours(c);
  const text =
    sf.extra_cluster_hours > 0
      ? `awake ${hoursText(sf.awake)}, plus ${String(sf.extra_cluster_hours)} extra cluster ${sf.extra_cluster_hours === 1 ? "hour" : "hours"}`
      : `awake ${hoursText(sf.awake)}`;
  return result(
    c,
    warehouses(c, sf.awake + sf.extra_cluster_hours, text, tibScannedPerDay(c)),
  );
}

export const cases: Case[] = data.cases as Case[];
export const results: CaseResult[] = cases.map(compare);

/** The cases, smallest data first. Each one sets the warehouse sizes and query shapes for data up to its own. */
const tiers = [...cases].sort((a, b) => a.data_tb - b.data_tb);

/** The most data a case in the data file sizes the warehouses for. */
export const maxDataTb: number = tiers[tiers.length - 1].data_tb;

/**
 * A case for any amount of data up to `maxDataTb`, at any number of queries a day. The warehouse
 * size, dbt's hours and what each query reads come from the smallest case that holds the data;
 * dbt's daily scan grows with the data at that case's rate. At a case's own data and queries, it
 * is that case.
 */
export function caseFor(dataTb: number, queriesPerDay: number): Case {
  const tier = tiers.find((c) => c.data_tb >= dataTb);
  if (!tier)
    throw new Error(
      `no case sizes the warehouses for ${String(dataTb)} TB; the largest holds ${String(maxDataTb)} TB`,
    );
  return {
    ...tier,
    id: `${tier.id}-sized`,
    name: `${String(dataTb)} TB, ${String(queriesPerDay)} queries a day`,
    data_tb: dataTb,
    queries_per_day: queriesPerDay,
    dbt_tib_scanned_per_day:
      (tier.dbt_tib_scanned_per_day * dataTb) / tier.data_tb,
  };
}

/**
 * The month an agent gets stuck in a loop on case `c`: a query that reads all of its data, every
 * few seconds, until someone notices. Snowflake stays awake around the clock at the case's size;
 * BigQuery on-demand bills every byte up to its default daily quota. The server costs the same.
 */
export function stuckFor(
  c: Case,
): CaseResult & { tib_per_day_asked: number; tib_per_day_billed: number } {
  const r = data.runaway;
  const asked =
    ((24 * 3600) / r.seconds_between_queries) *
    ((c.data_tb * 1000 ** 4) / 1024 ** 4);
  const billed = Math.min(asked, r.bigquery_query_usage_per_day_tib);
  return {
    ...result(c, warehouses(c, 24, "awake 24 hours a day", billed)),
    tib_per_day_asked: asked,
    tib_per_day_billed: billed,
  };
}

/** One case again at each query volume in the data file: the data stays the same, the questions grow. */
export const queryVolume: CaseResult[] = (() => {
  const base = cases.find((c) => c.id === data.query_volume.case);
  if (!base)
    throw new Error(
      `no case called ${data.query_volume.case} in cost-comparison.json`,
    );
  return data.query_volume.queries_per_day.map((queries) =>
    compare({ ...base, queries_per_day: queries }),
  );
})();
/** The same case and volumes, built in BigQuery and answered on a server. */
export const cloudBuilds: CloudBuild[] = queryVolume.map((r) =>
  builtInBigQuery(r.case),
);
export const readOn: string = data.read_on;
/** The read date as the pages print it, such as "27 October 2026". */
export const readOnText: string = new Date(
  `${data.read_on}T00:00:00Z`,
).toLocaleDateString("en-GB", {
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});
export const usdPerEur: number = data.fx.usd_per_eur;

/** Every price the comparison uses, for the sources table. */
export const sources: Price[] = [...prices.values()];

/** The sizing rules and Snowflake's billing rules, with their sources, for the method section. */
export const assumptions = {
  demand: data.demand,
  sizing,
  snowflake,
  cloud_build: data.cloud_build,
};

/** The warehouse-to-VM ratios, rounded, for the cases with at least `minDataTb` of data. */
export function ratiosFrom(minDataTb: number): { min: number; max: number } {
  const ratios = results
    .filter((r) => r.case.data_tb >= minDataTb)
    .flatMap((r) =>
      r.options
        .filter((o) => o.kind === "warehouse")
        .map((o) => o.monthly_usd / r.cheapest_vm_usd),
    );
  return {
    min: Math.round(Math.min(...ratios)),
    max: Math.round(Math.max(...ratios)),
  };
}

/** "0.8 to 1.3" or "20 to 37": the warehouse-to-VM ratios at one query volume, as the pages print them. */
export function volumeRatioText(index: number): string {
  const r = queryVolume.at(index);
  if (!r) throw new Error(`no query volume at index ${String(index)}`);
  const ratios = r.options
    .filter((o) => o.kind === "warehouse")
    .map((o) => o.monthly_usd / r.cheapest_vm_usd);
  const min = Math.min(...ratios);
  const max = Math.max(...ratios);
  const fmt = (n: number) => (n < 2 ? n.toFixed(1) : String(Math.round(n)));
  return `${fmt(min)} to ${fmt(max)}`;
}

export interface Runaway {
  days: number;
  seconds_between_queries: number;
  /** What the loop asks BigQuery to read in a day, and what the default quota lets it bill. */
  tib_per_day_asked: number;
  tib_per_day_billed: number;
  quota_tib_per_day: number;
  quota_source_url: string;
  planned: CaseResult;
  stuck: CaseResult;
}

/** The stuck loop on the data file's runaway case, as the cost page tells it. */
export const runaway: Runaway = (() => {
  const r = data.runaway;
  const base = cases.find((c) => c.id === r.case);
  if (!base)
    throw new Error(`no case called ${r.case} in cost-comparison.json`);
  const { tib_per_day_asked, tib_per_day_billed, ...stuck } = stuckFor(base);
  return {
    days,
    seconds_between_queries: r.seconds_between_queries,
    tib_per_day_asked,
    tib_per_day_billed,
    quota_tib_per_day: r.bigquery_query_usage_per_day_tib,
    quota_source_url: r.source_url,
    planned: compare(base),
    stuck,
  };
})();
