// What the reader of the cost calculator picks, and the month it prices: how much data, how many
// questions a day, and whether an agent is stuck in a loop. The cost model is the docs' own
// (apps/docs/src/lib/costs.ts), so the calculator and the cost page give the same figures for the
// same case.
import {
  caseFor,
  compare,
  maxDataTb,
  need,
  serversFor,
  stuckFor,
} from "./costs";
import type { CaseResult, LineKind, Need, Option, Specs } from "./costs";
import type { Scenario } from "./bill";

/** The data sizes the slider stops at, in TB. The largest is the most a case sizes the warehouses for. */
export const DATA_TB = [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10].filter(
  (tb) => tb <= maxDataTb,
);
export const PER_DAY = [100, 300, 1_000, 3_000, 10_000, 30_000];
/**
 * The landing page prices a Hetzner server, the best known of the two, while one in the list holds
 * the choice; past that, the cheapest server that does, which is Netcup's with extra NVMe.
 */
export const VENDOR = "Hetzner";

export interface Choice {
  dataTb: number;
  perDay: number;
  stuck: boolean;
}

/** The breakdown's rows: what each option pays for. A setup fee counts with its server. */
export const ROWS = [
  { kind: "compute", label: "Compute", hint: "queries and dbt" },
  { kind: "storage", label: "Storage", hint: "your data" },
  { kind: "server", label: "Server", hint: "the stack" },
  { kind: "backup", label: "Backups", hint: "off the server" },
] as const;
export type Row = (typeof ROWS)[number]["kind"];

export interface Cell {
  usd: number;
  /** What the amount pays for, such as "660 TiB scanned a month"; or why there is none. */
  note: string;
  /** The vendor's price page, when the cell has a price. */
  source_url?: string;
}

export interface Column {
  name: string;
  total: number;
  cells: Record<Row, Cell>;
}

export interface Month {
  scenario: Scenario;
  need: Need;
  server: {
    name: string;
    item: string;
    specs: Specs;
    source_url: string;
    quote: string;
    /** Why the server is not Hetzner's, or nothing when it is. */
    note: string;
  };
  serverUsd: number;
  lowUsd: number;
  highUsd: number;
  columns: Column[];
}

/** A month, or the need no server in the list meets. */
export type Priced = { month: Month } | { tooBig: Need };

export function dataText(tb: number): string {
  return tb < 1 ? `${String(Math.round(tb * 1000))} GB` : `${String(tb)} TB`;
}

const rowOf = (kind: LineKind): Row => (kind === "setup" ? "server" : kind);

/** What a cell says when an option pays nothing for that row. */
const EMPTY: Record<Option["kind"], Record<Row, string>> = {
  vm: {
    compute: "in the server's price",
    storage: "on the server's NVMe",
    server: "",
    backup: "",
  },
  warehouse: {
    compute: "",
    storage: "",
    server: "",
    backup: "in the vendor's price",
  },
};

function column(name: string, o: Option): Column {
  const cells = Object.fromEntries(
    ROWS.map(({ kind }) => {
      const lines = o.lines.filter((l) => rowOf(l.kind) === kind);
      const cell: Cell =
        lines.length === 0
          ? { usd: 0, note: EMPTY[o.kind][kind] }
          : {
              usd: lines.reduce((sum, l) => sum + l.usd, 0),
              note: lines.map((l) => l.what).join("; "),
              source_url: lines[0].source_url,
            };
      return [kind, cell];
    }),
  ) as Record<Row, Cell>;
  return { name, total: o.monthly_usd, cells };
}

export function priceFor(choice: Choice): Priced {
  const c = caseFor(choice.dataTb, choice.perDay);
  const n = need(c);
  if (serversFor(n).length === 0) return { tooBig: n };
  const r: CaseResult = choice.stuck ? stuckFor(c) : compare(c);
  const servers = r.options.filter((o) => o.kind === "vm");
  const server =
    servers.find((o) => o.machine?.vendor === VENDOR) ??
    servers.find((o) => o.monthly_usd === r.cheapest_vm_usd);
  if (!server?.machine) throw new Error(`no server option for ${c.name}`);
  const warehouses = r.options.filter((o) => o.kind === "warehouse");
  const short = (o: Option) => o.name.split(" ")[0];
  return {
    month: {
      scenario: {
        id: `${String(choice.dataTb)}-${String(choice.perDay)}-${String(choice.stuck)}`,
        label: c.name,
        lines: [
          { name: "Your server", monthly_usd: server.monthly_usd, flat: true },
          ...warehouses.map((o) => ({
            name: short(o),
            monthly_usd: o.monthly_usd,
            flat: false,
          })),
        ],
      },
      need: n,
      server: {
        name: server.name,
        item: server.machine.item,
        specs: server.machine.specs,
        source_url: server.machine.source_url,
        quote: server.machine.quote,
        note:
          server.machine.vendor === VENDOR
            ? ""
            : `No ${VENDOR} server with a listed price has the disk for this, so this is ${server.machine.vendor}'s, with extra NVMe.`,
      },
      serverUsd: server.monthly_usd,
      lowUsd: Math.min(...warehouses.map((o) => o.monthly_usd)),
      highUsd: Math.max(...warehouses.map((o) => o.monthly_usd)),
      columns: [
        column("Your server", server),
        ...warehouses.map((o) => column(short(o), o)),
      ],
    },
  };
}

const usd = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;
const times = (n: number) => (n < 2 ? n.toFixed(1) : String(Math.round(n)));

/** The month in one sentence, under the controls. */
export function verdict(m: Month): string {
  const ratio = `${times(m.lowUsd / m.serverUsd)} to ${times(m.highUsd / m.serverUsd)} times`;
  return `Your server, a ${m.server.name}, costs ${usd(m.serverUsd)} a month. BigQuery and Snowflake cost ${usd(m.lowUsd)} to ${usd(m.highUsd)}, ${ratio} as much.`;
}

/** Why the calculator has no server to price. */
export function tooBigText(choice: Choice, n: Need): string {
  return `No server in our list holds ${dataText(choice.dataTb)} at ${choice.perDay.toLocaleString("en-US")} questions a day. It would need ${String(n.cores)} cores, ${n.ram_gb.toFixed(0)} GB of RAM and ${(n.disk_gb / 1000).toFixed(1)} TB of disk, which takes a bigger machine than one listed here.`;
}

/** What the server must have for the choice, and what sets its thread count. */
const gb = (n: number) => Math.round(n).toLocaleString("en-US");

export function needText(n: Need): string {
  const why = {
    "busiest hour": "to answer the busiest hour",
    "answer time": "to answer each question in about 2 seconds",
    dbt: "to finish dbt overnight",
    minimum: "the least the stack runs with",
  }[n.threads_for];
  return `Needs ${String(n.cores)} cores, ${n.ram_gb.toFixed(0)} GB RAM and ${gb(n.disk_gb)} GB disk: ${String(n.threads)} DuckDB threads ${why}, and ${gb(n.stored_gb)} GB of DuckDB files.`;
}

export function specsText(s: Specs): string {
  const disk =
    s.disk_gb >= 1000
      ? `${(s.disk_gb / 1000).toFixed(1).replace(/\.0$/, "")} TB`
      : `${String(s.disk_gb)} GB`;
  return `${String(s.cores)} cores · ${String(s.ram_gb)} GB RAM · ${disk} NVMe`;
}
