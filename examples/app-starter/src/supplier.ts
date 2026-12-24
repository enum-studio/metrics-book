/**
 * The client of the supplier's API, and the one file to change for a real
 * supplier. Its answers are data from outside: they are read with a limit, and
 * only the fields below are taken.
 */
const TIMEOUT_MS = 3000;
const MAX_ANSWER = 64 * 1024;

export type SupplierOrder = {
  /** The supplier's own number. */
  number: string;
  status: "received" | "confirmed" | "shipped";
  expected: string;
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
  | { outcome: "refused"; message: string }
  /** The call never got there. */
  | { outcome: "unreached" }
  /** The call may have got there. */
  | { outcome: "unsure" };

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

function orderOf(said: Record<string, unknown>): SupplierOrder | undefined {
  const number = text(said.number, 40);
  const { status, expected } = said;
  if (
    number === undefined ||
    (status !== "received" && status !== "confirmed" && status !== "shipped") ||
    typeof expected !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/u.test(expected)
  )
    return undefined;
  const confirmed_at = time(said.confirmed_at);
  const left_at = time(said.left_at);
  return {
    number,
    status,
    expected,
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
        if (answer.status >= 400 && answer.status < 500) {
          const said = await body(answer).catch(() => ({ message: undefined }));
          return {
            outcome: "refused",
            message:
              answer.status === 401
                ? "The supplier did not accept this app's token."
                : (text(said.message) ?? "The supplier refused the order."),
          };
        }
        const taken = answer.ok ? orderOf(await body(answer)) : undefined;
        return taken
          ? { outcome: "taken", order: taken }
          : { outcome: "unsure" };
      } catch (error) {
        const { code } = ((error as Error).cause ?? {}) as { code?: string };
        return {
          outcome: code && NEVER_SENT.has(code) ? "unreached" : "unsure",
        };
      }
    },
    /** Where an order stands, or nothing when the supplier does not say. */
    async status(number: string): Promise<SupplierOrder | undefined> {
      try {
        const answer = await call(`/orders/${encodeURIComponent(number)}`);
        return answer.ok ? orderOf(await body(answer)) : undefined;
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
