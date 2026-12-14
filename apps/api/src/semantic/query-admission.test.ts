import { expect, it } from "vitest";
import {
  LANE_AGE_MS,
  QueryAdmissionWait,
  READ_HEAD_START,
  createQueryAdmission,
  type QueryAdmissionRequest,
} from "./query-admission.js";

const MIB = 1024 * 1024;
const signal = () => new AbortController().signal;
const ask = (
  reader: string,
  more: Partial<QueryAdmissionRequest> = {},
): QueryAdmissionRequest => ({
  reader,
  lane: "agent",
  rank: 0,
  heapBytes: MIB,
  signal: signal(),
  ...more,
});

/** Admits each request and records the order the grants arrive in. */
function recorder(admission: ReturnType<typeof createQueryAdmission>) {
  const granted: string[] = [];
  const releases = new Map<string, () => void>();
  const send = (name: string, request: QueryAdmissionRequest) =>
    admission.admit(request).then((release) => {
      granted.push(name);
      releases.set(name, release);
    });
  const release = async (name: string) => {
    releases.get(name)?.();
    await Promise.resolve();
    await Promise.resolve();
  };
  return { granted, send, release };
}

const settle = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

it("lets a lone reader use every unit at once", async () => {
  const admission = createQueryAdmission({ units: 12, heapBytes: 100 * MIB });
  const { granted, send } = recorder(admission);
  for (let block = 0; block < 13; block++)
    void send(`b${String(block)}`, ask("person:a", { rank: block }));
  await settle();
  expect(granted).toEqual(
    Array.from({ length: 12 }, (_, block) => `b${String(block)}`),
  );
  expect(admission.state()).toMatchObject({ freeUnits: 0, waiting: 1 });
});

it("serves a person's page read before agents and agents before background work", async () => {
  const admission = createQueryAdmission({ units: 1, heapBytes: 100 * MIB });
  const { granted, send, release } = recorder(admission);
  void send("first", ask("person:x"));
  await settle();
  void send("export", ask("service_account:e", { lane: "background" }));
  void send("agent", ask("person:m", { lane: "agent" }));
  void send("page", ask("person:p", { lane: "interactive" }));
  await settle();
  await release("first");
  await release("page");
  await release("agent");
  expect(granted).toEqual(["first", "page", "agent", "export"]);
});

it("takes turns between readers and keeps each reader's page order", async () => {
  const admission = createQueryAdmission({ units: 1, heapBytes: 100 * MIB });
  const { granted, send, release } = recorder(admission);
  void send("hold", ask("person:z"));
  await settle();
  for (const rank of [2, 0, 1])
    void send(`a${String(rank)}`, ask("person:a", { rank }));
  for (const rank of [1, 0])
    void send(`b${String(rank)}`, ask("person:b", { rank }));
  await settle();
  for (const name of ["hold", "a0", "b0", "a1", "b1"]) await release(name);
  expect(granted).toEqual(["hold", "a0", "b0", "a1", "b1", "a2"]);
});

it("gives a read a head start of three until its first query settles", async () => {
  const admission = createQueryAdmission({ units: 12, heapBytes: 100 * MIB });
  const { granted, send, release } = recorder(admission);
  for (let block = 0; block < 6; block++)
    void send(
      `q${String(block)}`,
      ask("person:a", { rank: block, read: "read-1", lane: "interactive" }),
    );
  await settle();
  expect(granted).toHaveLength(READ_HEAD_START);
  await release("q0");
  await settle();
  expect(granted).toHaveLength(6);
});

it("holds a reader to its share of the heap while another reader waits", async () => {
  const admission = createQueryAdmission({ units: 8, heapBytes: 10 * MIB });
  const { granted, send } = recorder(admission);
  for (let i = 0; i < 4; i++)
    void send(
      `a${String(i)}`,
      ask("person:a", { heapBytes: 3 * MIB, rank: i }),
    );
  await settle();
  // Alone, a takes what fits: three answers of 3 MiB in 10 MiB.
  expect(granted).toEqual(["a0", "a1", "a2"]);
  void send("b0", ask("person:b", { heapBytes: MIB }));
  await settle();
  // b fits the 1 MiB left and goes ahead of a's fourth.
  expect(granted).toEqual(["a0", "a1", "a2", "b0"]);
});

it("keeps two one-slot streams in flight at the api's 512 MiB floor", async () => {
  // 259 MiB of heap less the 139 MiB base, and one slot's 60 MiB per stream.
  const admission = createQueryAdmission({ units: 2, heapBytes: 120 * MIB });
  const { granted, send } = recorder(admission);
  void send("a0", ask("person:a", { heapBytes: 60 * MIB, rank: 0 }));
  void send("b0", ask("person:b", { heapBytes: 60 * MIB, rank: 0 }));
  await settle();
  expect(granted).toEqual(["a0", "b0"]);
});

it("moves a waiter up a lane once it has waited long enough", async () => {
  let clock = 0;
  const admission = createQueryAdmission(
    { units: 1, heapBytes: 100 * MIB },
    () => clock,
  );
  const { granted, send, release } = recorder(admission);
  void send("hold", ask("person:z"));
  await settle();
  void send("export", ask("service_account:e", { lane: "background" }));
  clock += 2 * LANE_AGE_MS;
  void send("page", ask("person:p", { lane: "interactive" }));
  await settle();
  await release("hold");
  expect(granted).toEqual(["hold", "export"]);
});

it("refuses a waiter whose deadline passes", async () => {
  const admission = createQueryAdmission({ units: 1, heapBytes: 4 * MIB });
  const { send } = recorder(admission);
  void send("hold", ask("person:z"));
  await settle();
  const deadline = new AbortController();
  const waiting = admission.admit(ask("person:a", { signal: deadline.signal }));
  deadline.abort();
  await expect(waiting).rejects.toBeInstanceOf(QueryAdmissionWait);
  expect(admission.state()).toMatchObject({ freeUnits: 0, waiting: 0 });
});

it("runs an answer larger than the whole heap budget alone", async () => {
  const admission = createQueryAdmission({ units: 4, heapBytes: 4 * MIB });
  const { granted, send, release } = recorder(admission);
  void send("huge", ask("person:a", { heapBytes: 50 * MIB }));
  void send("small", ask("person:b"));
  await settle();
  expect(granted).toEqual(["huge"]);
  await release("huge");
  expect(granted).toEqual(["huge", "small"]);
});

it("frees a unit once, however often its release is called", async () => {
  const admission = createQueryAdmission({ units: 2, heapBytes: 100 * MIB });
  const release = await admission.admit(ask("person:a"));
  release();
  release();
  expect(admission.state()).toMatchObject({
    freeUnits: 2,
    freeHeap: 100 * MIB,
  });
});

it("holds a read ahead of a click until nobody else waits, however long it has waited", async () => {
  let clock = 0;
  const admission = createQueryAdmission(
    { units: 2, heapBytes: 100 * MIB },
    () => clock,
  );
  const { granted, send, release } = recorder(admission);
  void send("one", ask("person:a", { lane: "interactive" }));
  void send("two", ask("person:b", { lane: "interactive" }));
  await settle();
  void send("ahead", ask("person:c", { lane: "interactive", prefetch: "p1" }));
  clock += 100 * LANE_AGE_MS;
  void send("export", ask("service_account:e", { lane: "background" }));
  await release("one");
  expect(granted).toEqual(["one", "two", "export"]);
  // Nobody waits now, but a unit must stay free for the next reader.
  await release("two");
  expect(granted).toEqual(["one", "two", "export"]);
  await release("export");
  expect(granted).toEqual(["one", "two", "export", "ahead"]);
});

it("leaves half the units and heap free beside reads ahead of a click", async () => {
  const admission = createQueryAdmission({ units: 4, heapBytes: 100 * MIB });
  const { granted, send, release } = recorder(admission);
  for (const name of ["a1", "a2", "a3"])
    void send(name, ask("person:a", { prefetch: "p1" }));
  await settle();
  expect(granted).toEqual(["a1", "a2"]);
  void send("page", ask("person:b", { lane: "interactive" }));
  await settle();
  expect(granted).toEqual(["a1", "a2", "page"]);
  for (const name of ["a1", "a2", "page"]) await release(name);
  expect(granted).toEqual(["a1", "a2", "page", "a3"]);

  const small = createQueryAdmission({ units: 4, heapBytes: 4 * MIB });
  const large = recorder(small);
  void large.send(
    "large",
    ask("person:a", { prefetch: "p2", heapBytes: 3 * MIB }),
  );
  await settle();
  expect(large.granted).toEqual([]);
});

it("runs a read ahead as the person's own once they click", async () => {
  const admission = createQueryAdmission({ units: 1, heapBytes: 100 * MIB });
  const { granted, send, release } = recorder(admission);
  // One unit can never stay half free, so nothing runs ahead of a click.
  void send(
    "clicked",
    ask("person:a", { lane: "interactive", prefetch: "p1" }),
  );
  void send(
    "hovered",
    ask("person:b", { lane: "interactive", prefetch: "p2" }),
  );
  await settle();
  expect(granted).toEqual([]);
  // Nobody waits for either yet, so neither holds back background work.
  expect(admission.state()).toMatchObject({ freeUnits: 1, waiting: 0 });
  admission.hurry("p1");
  await settle();
  expect(granted).toEqual(["clicked"]);
  void send("agent", ask("person:c"));
  void send("rest", ask("person:a", { lane: "interactive", prefetch: "p1" }));
  await settle();
  expect(admission.state()).toMatchObject({ freeUnits: 0, waiting: 2 });
  await release("clicked");
  expect(granted).toEqual(["clicked", "rest"]);
});
