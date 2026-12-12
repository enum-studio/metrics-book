import { describe, expect, it } from "vitest";
import { UNKEPT_MS, answerFlights, joinFlight } from "./answer-flights.js";

describe("answer flights", () => {
  it("lets readers wait for a key's read only once anfra admitted it", async () => {
    const flights = answerFlights();
    const lead = flights.lead("k");
    expect(lead).toBeDefined();
    // One read leads a key; a second asks no lead of its own.
    expect(flights.lead("k")).toBeUndefined();
    // Queued, such as a warm read behind live readers: nobody waits on it.
    expect(flights.running("k")).toBeUndefined();
    lead?.start();
    const flight = flights.running("k");
    expect(flight).toBeDefined();
    expect(flights.running("other")).toBeUndefined();
    let woke = false;
    const waiting = flight?.then(() => {
      woke = true;
    });
    await Promise.resolve();
    expect(woke).toBe(false);
    lead?.end();
    await waiting;
    expect(woke).toBe(true);
    expect(flights.size).toBe(0);
    // Ending twice is harmless, and never ends a later lead of the key.
    const next = flights.lead("k");
    lead?.end();
    expect(flights.size).toBe(1);
    next?.end();
    expect(flights.size).toBe(0);
  });

  it("lets readers run their own for a while after a read that kept nothing", () => {
    let clock = 0;
    const flights = answerFlights(() => clock);
    flights.lead("big")?.end({ kept: false });
    // Readers neither lead nor wait: each runs its own read.
    expect(flights.lead("big")).toBeUndefined();
    expect(flights.running("big")).toBeUndefined();
    clock = UNKEPT_MS;
    expect(flights.lead("big")).toBeDefined();
    // A failed or stopped read says nothing of the next: leading goes on.
    flights.lead("down")?.end();
    expect(flights.lead("down")).toBeDefined();
    flights.lead("kept")?.end({ kept: true });
    expect(flights.lead("kept")).toBeDefined();
  });

  it("stops waiting with the reader's own deadline", async () => {
    const forever = new Promise<void>(() => {});
    const deadline = new AbortController();
    const waiting = joinFlight(forever, deadline.signal);
    deadline.abort(new Error("deadline"));
    await expect(waiting).rejects.toThrow("deadline");
    await expect(joinFlight(forever, deadline.signal)).rejects.toThrow(
      "deadline",
    );
    await expect(
      joinFlight(Promise.resolve(), new AbortController().signal),
    ).resolves.toBeUndefined();
  });
});
