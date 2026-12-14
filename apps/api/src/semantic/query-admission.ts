import type { Principal } from "../access/principal.js";

/**
 * Who goes first when anfra is busy: a person reading a page, then an agent or
 * a script, then work nobody waits on (exports, alert checks).
 */
export type QueryLane = "interactive" | "agent" | "background";
const LANES: readonly QueryLane[] = ["interactive", "agent", "background"];

/** A waiter this old moves up one lane, so no lane waits forever. */
export const LANE_AGE_MS = 2_000;
/** Until a read's first query settles, it has at most this many in flight. */
export const READ_HEAD_START = 3;
const SETTLED_READS_KEPT = 4096;

export type QueryAdmissionRequest = {
  /** Shared by every query one caller sends: `kind:id` of the principal. */
  reader: string;
  lane: QueryLane;
  /** Lower goes first within the reader: a page's block position. */
  rank: number;
  /** The heap one answer may take while it is built and parsed. */
  heapBytes: number;
  /** The page read it belongs to, if any, for the head start. */
  read?: string;
  /**
   * The read ahead of a click it belongs to, if any. Nobody asked for it yet,
   * so it goes only while no other query waits and at least half the units
   * and heap stay free after it, however long it has waited, until hurry()
   * says the person clicked.
   */
  prefetch?: string;
  signal: AbortSignal;
};

export class QueryAdmissionWait extends Error {
  readonly cancelled: boolean;
  constructor(signal: AbortSignal) {
    super("anfra query slot was not available before its deadline");
    this.name = "QueryAdmissionWait";
    this.cancelled =
      signal.reason instanceof DOMException &&
      signal.reason.name === "AbortError";
  }
}

/**
 * The warm-up's service accounts (services/answer-warm-up.ts): read last, and
 * left out of usage by usage_rollup(), which names the prefix too.
 */
export const WARM_ACCOUNT_PREFIX = "answer_warm_up_";

export function laneOf(principal: Principal): QueryLane {
  if (principal.page_export !== undefined) return "background";
  if (
    principal.kind === "service_account" &&
    principal.id.startsWith(WARM_ACCOUNT_PREFIX)
  )
    return "background";
  if (principal.via === "alert_check") return "background";
  if (principal.via === "browser") return "interactive";
  return "agent";
}

type Waiter = QueryAdmissionRequest & {
  since: number;
  grant: () => void;
};

/**
 * One budget per api process for queries in flight to anfra: `units` queries
 * at once and `heapBytes` of answers being built. A reader alone may use all
 * of it. Under contention lanes go in order (with aging), readers in a lane
 * take turns one query at a time, and within a reader the lowest rank goes
 * first; while several readers wait, each holds at most an equal share of the
 * heap. A read ahead of a click goes after all of them and leaves half free.
 */
export function createQueryAdmission(
  capacity: { units: number; heapBytes: number },
  now: () => number = () => performance.now(),
) {
  if (!Number.isInteger(capacity.units) || capacity.units < 1)
    throw new Error("query admission needs at least one unit");
  let freeUnits = capacity.units;
  let freeHeap = capacity.heapBytes;
  const waiting = new Set<Waiter>();
  const heldBy = new Map<string, number>();
  // In flight per page read until its first query settles, then settled.
  const reads = new Map<string, number>();
  const settledReads = new Set<string>();
  // Readers in the order they were last served; the least recent goes first.
  const served = new Map<string, number>();
  let turn = 0;
  // Reads ahead whose page the person opened; the oldest is forgotten first.
  const hurried = new Set<string>();
  const ahead = ({ prefetch }: QueryAdmissionRequest) =>
    prefetch !== undefined && !hurried.has(prefetch);
  /** Whether a read ahead would leave readers half of everything. */
  const sparesHalf = (waiter: Waiter) =>
    (freeUnits - 1) * 2 >= capacity.units &&
    (freeHeap - waiter.heapBytes) * 2 >= capacity.heapBytes;

  const laneIndex = (waiter: Waiter, at: number) =>
    Math.max(
      0,
      LANES.indexOf(waiter.lane) -
        Math.floor((at - waiter.since) / LANE_AGE_MS),
    );

  function headStartFull(waiter: Waiter) {
    if (waiter.read === undefined || settledReads.has(waiter.read))
      return false;
    return (reads.get(waiter.read) ?? 0) >= READ_HEAD_START;
  }

  function next(): Waiter | undefined {
    const at = now();
    const asked = [...waiting].filter((waiter) => !ahead(waiter));
    const inLine = asked.length > 0 ? asked : [...waiting].filter(sparesHalf);
    const waitingReaders = new Set<string>();
    for (const waiter of inLine) waitingReaders.add(waiter.reader);
    const readers = new Set(waitingReaders);
    for (const reader of heldBy.keys()) readers.add(reader);
    const share = capacity.heapBytes / readers.size;
    // Each reader's turn is fixed by when it was last served, then by its
    // earliest waiter, so the order below is total.
    const firstSince = new Map<string, number>();
    for (const waiter of inLine)
      firstSince.set(
        waiter.reader,
        Math.min(firstSince.get(waiter.reader) ?? Infinity, waiter.since),
      );
    const key = (waiter: Waiter) =>
      [
        laneIndex(waiter, at),
        served.get(waiter.reader) ?? -1,
        firstSince.get(waiter.reader) ?? 0,
      ] as const;
    const queue = inLine.sort((a, b) => {
      const [left, right] = [key(a), key(b)];
      for (let i = 0; i < left.length; i++)
        if (left[i] !== right[i]) return (left[i] ?? 0) - (right[i] ?? 0);
      if (a.reader !== b.reader) return a.reader < b.reader ? -1 : 1;
      return a.rank - b.rank || a.since - b.since;
    });
    for (const waiter of queue) {
      if (headStartFull(waiter)) continue;
      const held = heldBy.get(waiter.reader) ?? 0;
      // Past its share while another reader waits: let that reader go first.
      if (
        held > 0 &&
        held + waiter.heapBytes > share &&
        waitingReaders.size > 1
      )
        continue;
      // The first that may go waits for room rather than being overtaken by
      // smaller answers, so a large answer is never starved.
      return waiter.heapBytes <= freeHeap ? waiter : undefined;
    }
    return undefined;
  }

  function pump() {
    while (freeUnits > 0) {
      const waiter = next();
      if (waiter === undefined) return;
      waiter.grant();
    }
  }

  function admit(request: QueryAdmissionRequest): Promise<() => void> {
    // An answer that could take more than the whole budget runs alone.
    request = {
      ...request,
      heapBytes: Math.min(request.heapBytes, capacity.heapBytes),
    };
    return new Promise((resolve, reject) => {
      const { signal } = request;
      const waiter: Waiter = {
        ...request,
        since: now(),
        grant: () => {
          waiting.delete(waiter);
          signal.removeEventListener("abort", expire);
          freeUnits -= 1;
          freeHeap -= request.heapBytes;
          heldBy.set(
            request.reader,
            (heldBy.get(request.reader) ?? 0) + request.heapBytes,
          );
          // Re-inserted so the map's order is least recently served first.
          served.delete(request.reader);
          served.set(request.reader, turn++);
          if (served.size > SETTLED_READS_KEPT)
            served.delete(served.keys().next().value ?? "");
          if (request.read !== undefined && !settledReads.has(request.read))
            reads.set(request.read, (reads.get(request.read) ?? 0) + 1);
          let released = false;
          resolve(() => {
            if (released) return;
            released = true;
            freeUnits += 1;
            freeHeap += request.heapBytes;
            const held = (heldBy.get(request.reader) ?? 0) - request.heapBytes;
            if (held > 0) heldBy.set(request.reader, held);
            else heldBy.delete(request.reader);
            if (request.read !== undefined && reads.delete(request.read)) {
              settledReads.add(request.read);
              // Oldest first: a read long finished needs no entry.
              if (settledReads.size > SETTLED_READS_KEPT)
                settledReads.delete(settledReads.values().next().value ?? "");
            }
            pump();
          });
        },
      };
      const expire = () => {
        waiting.delete(waiter);
        reject(new QueryAdmissionWait(signal));
        pump();
      };
      if (signal.aborted) {
        reject(new QueryAdmissionWait(signal));
        return;
      }
      waiting.add(waiter);
      signal.addEventListener("abort", expire, { once: true });
      pump();
    });
  }

  /** The person opened the page a read ahead was made for: it is theirs now. */
  function hurry(prefetch: string) {
    hurried.delete(prefetch);
    hurried.add(prefetch);
    if (hurried.size > SETTLED_READS_KEPT)
      hurried.delete(hurried.values().next().value ?? "");
    pump();
  }

  return {
    admit,
    hurry,
    /**
     * What background work looks at before it starts: free units and heap, and
     * who waits. A read ahead of a click is nobody waiting.
     */
    state: () => ({
      freeUnits,
      freeHeap,
      waiting: [...waiting].filter((waiter) => !ahead(waiter)).length,
    }),
  };
}
