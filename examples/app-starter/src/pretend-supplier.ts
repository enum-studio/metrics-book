/**
 * A supplier that is not real, to try the app with: an HTTP server of its own
 * that takes an order, confirms it after a moment and then says it has left.
 * It keeps its orders in memory. Nothing is ordered anywhere.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { nodeListener } from "./node.ts";

const CONFIRMED_AFTER_MS = 10_000;
const LEFT_AFTER_MS = 40_000;
const MOST_OF_ONE = 1000;
const MAX_ORDERS = 500;
const MAX_REQUEST = 64 * 1024;

type Kept = { number: string; key: string; at: number; expected: string };

const digest = (value: string) => createHash("sha256").update(value).digest();

export function pretendSupplier({
  token,
  now = Date.now,
  most = MAX_ORDERS,
}: {
  token: string;
  now?: () => number;
  most?: number;
}) {
  if (token === "") throw new Error("The pretend supplier needs a token");
  const expected = digest(`Bearer ${token}`);
  // Oldest first, as a Map keeps them.
  const orders = new Map<string, Kept>();
  // From the clock, so a restart does not give out the same numbers again.
  let last = Math.floor(now() / 1000) % 1_000_000;

  const answer = (body: object, status = 200) =>
    Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
  const refused = (status: number, message: string) =>
    answer({ message, pretend: true }, status);
  const state = ({ number, at, expected: day }: Kept) => {
    const age = now() - at;
    const iso = (after: number) => new Date(at + after).toISOString();
    return {
      number,
      status:
        age >= LEFT_AFTER_MS
          ? "shipped"
          : age >= CONFIRMED_AFTER_MS
            ? "confirmed"
            : "received",
      expected: day,
      ...(age >= CONFIRMED_AFTER_MS && {
        confirmed_at: iso(CONFIRMED_AFTER_MS),
      }),
      ...(age >= LEFT_AFTER_MS && { left_at: iso(LEFT_AFTER_MS) }),
      pretend: true,
    };
  };

  return async (request: Request): Promise<Response> => {
    const given = digest(request.headers.get("authorization") ?? "");
    if (!timingSafeEqual(given, expected))
      return refused(401, "A token is needed");
    const { pathname } = new URL(request.url);
    const asked = `${request.method} ${pathname}`;
    if (asked === "GET /")
      return answer({ name: "Pretend supplier", pretend: true });
    if (request.method === "GET" && pathname.startsWith("/orders/")) {
      const number = pathname.slice("/orders/".length);
      const found = [...orders.values()].find((each) => each.number === number);
      return found
        ? answer(state(found))
        : refused(404, "There is no such order");
    }
    if (asked !== "POST /orders") return refused(404, "Nothing here");

    const key = request.headers.get("idempotency-key") ?? "";
    if (key === "" || key.length > 200)
      return refused(400, "An order needs an Idempotency-Key");
    const first = orders.get(key);
    if (first) return answer(state(first));
    const text = await request.text();
    if (text.length > MAX_REQUEST)
      return refused(413, "The order is too large");
    let sent: { lines?: unknown; wanted?: unknown };
    try {
      sent = JSON.parse(text) as typeof sent;
    } catch {
      return refused(400, "This is not an order");
    }
    const lines = Array.isArray(sent?.lines)
      ? (sent.lines as { units?: unknown }[])
      : [];
    if (
      lines.length === 0 ||
      !lines.every((line) => Number.isInteger(line?.units)) ||
      typeof sent.wanted !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/u.test(sent.wanted)
    )
      return refused(400, "This is not an order");
    if (lines.some((line) => Number(line.units) > MOST_OF_ONE))
      return refused(422, "We cannot deliver more than 1,000 of one product.");
    last += 1;
    const kept = {
      number: `NW-${String(last)}`,
      key,
      at: now(),
      expected: sent.wanted,
    };
    orders.set(key, kept);
    for (const old of orders.keys()) {
      if (orders.size <= most) break;
      orders.delete(old);
    }
    return answer(state(kept), 201);
  };
}

/** Starts it on this machine alone, unless `host` says otherwise. */
export function startPretendSupplier(
  token: string,
  port: number,
  host = "127.0.0.1",
) {
  const address = `http://${host}:${String(port)}`;
  const server = createServer(
    { requestTimeout: 10_000, headersTimeout: 5_000 },
    nodeListener(pretendSupplier({ token }), address),
  );
  server.maxConnections = 50;
  server.listen(port, host, () => {
    console.log(`Pretend supplier on ${address}. Nothing real is ordered.`);
  });
  return address;
}

if (import.meta.main) {
  const token = process.env.SUPPLIER_TOKEN;
  if (!token)
    throw new Error("Set SUPPLIER_TOKEN, to the same value as the app has");
  startPretendSupplier(token, Number(process.env.SUPPLIER_PORT ?? 5175));
}
