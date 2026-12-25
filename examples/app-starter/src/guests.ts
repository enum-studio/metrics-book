/**
 * The guests of an open demo: visitors nobody signed in, each with orders of
 * their own that nobody else sees. They are kept in memory alone, for a day at
 * most and no longer than this server runs. An app for your people alone needs
 * none of it: leave `guests` out of the settings, and no guest gets in.
 */
import { firstOrders } from "./catalog.ts";
import type { Order } from "./orders.ts";
import type { Orders } from "./store.ts";

/** The most drafts of one guest, and apart from them the most orders they sent. */
const MOST_DRAFTS = 3;
const MOST_SENT = 10;
/**
 * The most orders of all guests. Over it the one that was left alone the longest
 * goes, and nobody is refused. At ALL_CHANGES a minute that takes about ten
 * minutes, so what a guest saved in the last few is safe.
 */
const MOST = 6000;
/** The most changes a minute, of one guest and of all of them. */
const CHANGES = 30;
const ALL_CHANGES = 600;
const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

export const FULL = `You have ${String(MOST_DRAFTS)} drafts. Delete one first.`;
export const SENT_ALL = `A guest sends ${String(MOST_SENT)} orders at most.`;
export const BUSY = "The demo is busy. Try again in a moment.";

/** Metrics Book gives a guest an id that begins like this, and no person one. */
export const isGuest = (id: string) => id.startsWith("guest:");

export function openGuests(now: () => number) {
  /** The one that was changed last stands last, as a Map keeps them. */
  const kept = new Map<string, { owner: string; until: number; doc: string }>();
  const sending = new Map<string, string>();
  const asked = new Map<string, number>();
  // The samples have the numbers up to here.
  let last = Math.max(
    ...firstOrders(now()).map(({ id }) => Number(id.slice(3))),
  );
  let change = 0;
  let minute = 0;
  let changes = new Map<string, number>();
  let all = 0;

  const drop = (id: string) => {
    kept.delete(id);
    asked.delete(id);
  };
  const dropOld = () => {
    for (const [id, { until }] of kept) if (until <= now()) drop(id);
  };
  const read = (doc: string) => JSON.parse(doc) as Order;

  /** The orders of one guest, and no others: anybody else's is not there. */
  const of = (owner: string): Orders => {
    dropOld();
    const mine = (id: string) => {
      const found = kept.get(id);
      return found?.owner === owner ? found : undefined;
    };
    return {
      sending,
      asked,
      all: () =>
        [...kept.values()]
          .filter((each) => each.owner === owner)
          .map(({ doc }) => read(doc)),
      order(id) {
        const found = mine(id);
        return found && read(found.doc);
      },
      save(order) {
        const found = kept.get(order.id);
        if (found && found.owner !== owner)
          throw new Error(`${order.id} is not this guest's`);
        kept.delete(order.id);
        kept.set(order.id, {
          owner,
          until: found?.until ?? now() + DAY_MS,
          doc: JSON.stringify({ ...order, change: ++change }),
        });
        for (const [id] of kept) {
          if (kept.size <= MOST) break;
          drop(id);
        }
      },
      nextId: () => `PO-${String(++last)}`,
      remove(id) {
        if (mine(id)) drop(id);
      },
      nameOf: () => undefined,
    };
  };
  return {
    of,
    /**
     * Counts one change that is about to be made, or says no. Ask it last, so that
     * a refused change uses up nobody's: neither does one over a guest's own.
     */
    mayChange(owner: string): boolean {
      const current = Math.floor(now() / MINUTE_MS);
      if (current !== minute) {
        minute = current;
        changes = new Map();
        all = 0;
      }
      const own = changes.get(owner) ?? 0;
      if (own >= CHANGES || all >= ALL_CHANGES) return false;
      changes.set(owner, own + 1);
      all += 1;
      return true;
    },
    /** Whether this guest sent as many orders as one may, on top of Metrics Book's own limits. */
    sentAll: (owner: string) =>
      of(owner)
        .all()
        .filter(({ state }) => state !== "draft").length >= MOST_SENT,
    /** Why this guest can start no order now, or nothing. */
    full(owner: string): string | undefined {
      const open = of(owner)
        .all()
        .filter(({ state }) => state === "draft");
      return open.length >= MOST_DRAFTS ? FULL : undefined;
    },
  };
}
