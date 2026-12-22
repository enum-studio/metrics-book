import { expect, it } from "vitest";
import { followRoom, type Padding, type RoomMap, type RoomState } from "./room";

const OPEN: Padding = { top: 60, right: 64, bottom: 110, left: 20 };
const RISEN: Padding = { ...OPEN, bottom: 332 };

/** A map 400 by 800 px, a degree to every 10 px, that writes down what it is told. */
function stubMap(moving: boolean) {
  const calls: [string, unknown, unknown?][] = [];
  const ends: (() => void)[] = [];
  const map: RoomMap & { moving: boolean } = {
    moving,
    getContainer: () => ({ clientWidth: 400, clientHeight: 800 }),
    unproject: ([x, y]) => ({ lng: x / 10, lat: -y / 10 }),
    jumpTo: (options) => calls.push(["jumpTo", options]),
    fitBounds: (box, options) => calls.push(["fitBounds", box, options]),
    isMoving() {
      return this.moving;
    },
    once: (_, listener) => ends.push(listener),
    off: (_, listener) => {
      ends.splice(ends.indexOf(listener), 1);
    },
  };
  const end = () => {
    map.moving = false;
    for (const listener of ends.splice(0)) listener();
  };
  return { map, calls, end };
}

const state = (leaving = false): RoomState => ({
  now: OPEN,
  from: null,
  leaving,
});

// The land the open map showed: between its paddings, before the list rose.
const OPEN_LAND = [
  [2, -69],
  [33.6, -6],
];

it("fits the land a phone's map showed into what its risen list leaves, once", () => {
  const { map, calls } = stubMap(false);
  followRoom(map, state(), RISEN);
  expect(calls.map(([name]) => name)).toEqual(["jumpTo", "fitBounds"]);
  expect(calls[0]?.[1]).toMatchObject({ padding: RISEN });
  // The map's own padding counts in a fit, so the fit names none.
  expect(calls[1]).toEqual(["fitBounds", OPEN_LAND, { duration: 0 }]);
});

it("fits the land once a move ends, in the room it was set out in", () => {
  const { map, calls, end } = stubMap(true);
  const room = state();
  // React undoes an effect's wait before it runs the effect again.
  followRoom(map, room, RISEN)?.();
  // A second change during the same move counts from where the move began.
  const undo = followRoom(map, room, { ...RISEN, bottom: 340 });
  expect(calls).toEqual([]);
  end();
  expect(calls.map(([name]) => name)).toEqual(["jumpTo", "fitBounds"]);
  expect(calls[0]?.[1]).toEqual({ padding: { ...RISEN, bottom: 340 } });
  expect(calls[1]).toEqual(["fitBounds", OPEN_LAND, { duration: 0 }]);
  expect(room.from).toBeNull();
  undo?.();
});

it("ends the way back from a place where it means to, only in the new room", () => {
  const { map, calls, end } = stubMap(true);
  followRoom(map, state(true), RISEN);
  end();
  expect(calls).toEqual([["jumpTo", { padding: RISEN }]]);
});

it("leaves the streets where they are when the room changes beside them", () => {
  const { map, calls } = stubMap(false);
  followRoom(map, state(), { ...OPEN, left: 424 });
  expect(calls.map(([name]) => name)).toEqual(["jumpTo"]);
});
