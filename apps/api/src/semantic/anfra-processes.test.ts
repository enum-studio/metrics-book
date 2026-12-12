import { describe, expect, it } from "vitest";
import {
  ANFRA_DOWN_MS,
  createAnfraProcesses,
  withAddress,
} from "./anfra-processes.js";

const BASE = new URL("http://anfra:7878");
const FOUR = ["10.0.0.4", "10.0.0.2", "10.0.0.3", "10.0.0.1"];

async function pool(addresses: readonly string[] = FOUR, now = () => 0) {
  let asked = 0;
  const processes = createAnfraProcesses(BASE, {
    resolve: () => {
      asked += 1;
      return Promise.resolve(addresses);
    },
    now,
  });
  await processes.addresses();
  return { processes, asked: () => asked };
}

describe("anfra processes", () => {
  it("lets a lone request use any free process, taking turns among them", async () => {
    const { processes } = await pool();
    const used = new Set<string>();
    for (let index = 0; index < 8; index += 1) {
      const lease = processes.take();
      used.add(lease.address);
      lease.release();
    }
    expect([...used].sort()).toEqual([...FOUR].sort());
  });

  it("sends a query to the free process while the others are busy", async () => {
    const { processes } = await pool();
    const busy = [processes.take(), processes.take(), processes.take()];
    const free = FOUR.find(
      (address) => !busy.some((lease) => lease.address === address),
    );
    const lone = processes.take();
    expect(lone.address).toBe(free);
    // Each process now has one: the next goes to the least busy again.
    busy[0]?.release();
    expect(processes.take().address).toBe(busy[0]?.address);
  });

  it("spreads a page's queries one per process before any gets a second", async () => {
    const { processes } = await pool();
    const leases = Array.from({ length: 8 }, () => processes.take());
    const counts = new Map<string, number>();
    for (const lease of leases)
      counts.set(lease.address, (counts.get(lease.address) ?? 0) + 1);
    expect([...counts.values()]).toEqual([2, 2, 2, 2]);
  });

  it("keeps ANFRA_URL's scheme, port and path and changes only the address", async () => {
    const { processes } = await pool();
    const lease = processes.take();
    expect(lease.url.protocol).toBe("http:");
    expect(lease.url.port).toBe("7878");
    expect(FOUR).toContain(lease.url.hostname);
    expect(withAddress(BASE, "fd00::4").host).toBe("[fd00::4]:7878");
  });

  it("passes over a process that refused a connection until it may be back", async () => {
    let clock = 0;
    const { processes } = await pool(FOUR, () => clock);
    const refused = processes.take();
    refused.down();
    refused.release();
    const again = Array.from({ length: 6 }, () => processes.take());
    expect(again.map((each) => each.address)).not.toContain(refused.address);
    for (const each of again) each.release();
    clock += ANFRA_DOWN_MS;
    const back = Array.from({ length: 4 }, () => processes.take());
    expect(back.map((each) => each.address)).toContain(refused.address);
  });

  it("sends to another process than the one that just refused", async () => {
    const { processes } = await pool(["10.0.0.1", "10.0.0.2"]);
    for (const address of ["10.0.0.1", "10.0.0.2"])
      expect(processes.take(undefined, address).address).not.toBe(address);
  });

  it("sends to the process asked for while it is served, else the least busy", async () => {
    const { processes } = await pool();
    expect(processes.take("10.0.0.3").address).toBe("10.0.0.3");
    expect(FOUR).toContain(processes.take("10.9.9.9").address);
  });

  it("resolves the service name again for replicas that came or went", async () => {
    let clock = 0;
    let answer = ["10.0.0.1"];
    const processes = createAnfraProcesses(BASE, {
      resolve: () => Promise.resolve(answer),
      now: () => clock,
      resolveMs: 1_000,
    });
    expect(await processes.addresses()).toEqual(["10.0.0.1"]);
    answer = ["10.0.0.1", "10.0.0.2"];
    expect(await processes.addresses()).toEqual(["10.0.0.1"]);
    clock = 1_000;
    expect(await processes.addresses()).toEqual(["10.0.0.1", "10.0.0.2"]);
    expect(processes.count()).toBe(2);
  });

  it("keeps the last answer when the resolver fails", async () => {
    let clock = 0;
    let fail = false;
    const processes = createAnfraProcesses(BASE, {
      resolve: () =>
        fail ? Promise.reject(new Error("EAI_AGAIN")) : Promise.resolve(FOUR),
      now: () => clock,
      resolveMs: 1_000,
    });
    await processes.addresses();
    fail = true;
    clock = 1_000;
    expect(await processes.addresses()).toHaveLength(4);
  });

  it("sends to ANFRA_URL as it is before the first answer, and for an address or localhost", async () => {
    const unresolved = createAnfraProcesses(BASE, {
      resolve: () => new Promise(() => undefined),
    });
    expect(unresolved.take().url.href).toBe(BASE.href);
    for (const href of ["http://127.0.0.1:7878", "http://localhost:9"]) {
      let asked = 0;
      const fixed = createAnfraProcesses(new URL(href), {
        resolve: () => {
          asked += 1;
          return Promise.resolve(FOUR);
        },
      });
      expect(await fixed.addresses()).toEqual([new URL(href).hostname]);
      expect(fixed.take().url.href).toBe(new URL(href).href);
      expect(asked).toBe(0);
    }
  });
});
