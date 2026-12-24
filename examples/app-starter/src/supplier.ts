/**
 * The client of the supplier's API, and the one file to change for a real
 * supplier. Its answers are data from outside: they are read with a limit, and
 * only the fields below are taken.
 */
import { isDay } from "./orders.ts";

const TIMEOUT_MS = 3000;
const MAX_ANSWER = 64 * 1024;

export type SupplierOrder = {
  /** The supplier's own number. */
  number: string;
  status: "received" | "confirmed" | "shipped";
  /** Left out where the supplier names no real day. */
  expected?: string;
  confirmed_at?: string;
  left_at?: string;
};
export type SupplierRequest = {
  lines: { sku: string; product: string; units: number }[];
  wanted: string;
  note: string;
};
export type Placed =
  | { outcome: "taken"; order: SupplierOrder }
  /** The supplier's own no to this order. It settles an earlier send too. */
  | { outcome: "refused"; message: string }
  /** This call ordered nothing. It says nothing of an earlier one. */
  | { outcome: "not_taken"; message: string }
  /** The call may have got there. */
  | { outcome: "unsure" };

/** The status of a business refusal: "unprocessable". */
const REFUSED = 422;
/**
 * The statuses that say this call was turned away before anything was ordered.
 * Every other one, such as 408, 409 or 425, leaves it open.
 */
const TURNED_AWAY = new Set([400, 401, 403, 404, 405, 413, 415, 429]);

/** Errors that happen before a request leaves this machine. */
const NEVER_SENT = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
]);

const text = (value: unknown, most = 200) =>
  typeof value === "string" && value !== "" ? value.slice(0, most) : undefined;
const time = (value: unknown) =>
  typeof value === "string" && !Number.isNaN(Date.parse(value))
    ? value
    : undefined;

/** Whether a text can be a supplier's order number: it goes into an address. */
export const isNumber = (value: string) =>
  value !== "" && value.length <= 40 && value !== "." && value !== "..";

function orderOf(said: Record<string, unknown>): SupplierOrder | undefined {
  const number = text(said.number, 40);
  const { status, expected } = said;
  if (
    number === undefined ||
    !isNumber(number) ||
    (status !== "received" && status !== "confirmed" && status !== "shipped")
  )
    return undefined;
  const confirmed_at = time(said.confirmed_at);
  const left_at = time(said.left_at);
  return {
    number,
    status,
    ...(isDay(expected) && { expected }),
    ...(confirmed_at && { confirmed_at }),
    ...(left_at && { left_at }),
  };
}

async function body(answer: Response): Promise<Record<string, unknown>> {
  let size = 0;
  const parts: Uint8Array[] = [];
  for await (const part of answer.body ?? []) {
    size += part.byteLength;
    if (size > MAX_ANSWER) throw new Error("The answer is too long");
    parts.push(part);
  }
  const said: unknown = JSON.parse(Buffer.concat(parts).toString("utf8"));
  if (typeof said !== "object" || said === null)
    throw new Error("Not an answer");
  return said as Record<string, unknown>;
}

export function supplierClient({
  url,
  token,
  timeoutMs = TIMEOUT_MS,
}: {
  url: string;
  token: string;
  timeoutMs?: number;
}) {
  const call = (path: string, init: RequestInit = {}) =>
    fetch(`${url.replace(/\/$/u, "")}${path}`, {
      ...init,
      // The token goes to the address in the settings and no other.
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { ...init.headers, Authorization: `Bearer ${token}` },
    });

  return {
    /** Orders once per `key`: the same one again gets the first answer. */
    async place(order: SupplierRequest, key: string): Promise<Placed> {
      try {
        const answer = await call("/orders", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": key,
          },
          body: JSON.stringify(order),
        });
        const { status } = answer;
        if (status === REFUSED || TURNED_AWAY.has(status)) {
          const said = await body(answer).catch(() => ({ message: undefined }));
          const words = text(said.message);
          if (status === REFUSED)
            return {
              outcome: "refused",
              message: words ?? "The supplier refused the order.",
            };
          return {
            outcome: "not_taken",
            message:
              status === 401 || status === 403
                ? "The supplier did not accept this app's token."
                : status === 429
                  ? "The supplier is busy. Try again in a while."
                  : (words ?? "The supplier did not take the order."),
          };
        }
        const taken = answer.ok ? orderOf(await body(answer)) : undefined;
        return taken
          ? { outcome: "taken", order: taken }
          : { outcome: "unsure" };
      } catch (error) {
        const { code } = ((error as Error).cause ?? {}) as { code?: string };
        return code && NEVER_SENT.has(code)
          ? {
              outcome: "not_taken",
              message: "The supplier does not answer. Nothing was sent.",
            }
          : { outcome: "unsure" };
      }
    },
    /** Where an order stands, or nothing when the supplier does not say. */
    async status(number: string): Promise<SupplierOrder | undefined> {
      try {
        const answer = await call(`/orders/${encodeURIComponent(number)}`);
        const said = answer.ok ? orderOf(await body(answer)) : undefined;
        // Another order's news is not this one's.
        return said?.number === number ? said : undefined;
      } catch {
        return undefined;
      }
    },
    /** Whether the supplier says it is the pretend one. Nothing when it cannot say. */
    async pretend(): Promise<boolean | undefined> {
      try {
        const answer = await call("/");
        return answer.ok && (await body(answer)).pretend === true;
      } catch {
        return undefined;
      }
    },
  };
}
export type SupplierClient = ReturnType<typeof supplierClient>;
