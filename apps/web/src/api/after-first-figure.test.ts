import { afterEach, expect, it, vi } from "vitest";
import {
  afterFirstFigure,
  firstFigure,
  WAIT_CAP_MS,
  waits,
} from "./after-first-figure";

function at(address: string) {
  history.replaceState(null, "", address);
}

afterEach(() => {
  at("/");
  performance.clearMarks();
  performance.clearMeasures();
  vi.useRealTimers();
});

it.each([
  ["GET", "/api/v1/me/notifications/count"],
  ["GET", "/api/v1/me/saved/state?kind=page"],
  ["GET", "/api/v1/me/saved"],
  ["GET", "/api/v1/me/views?page=a"],
  ["GET", "/api/v1/me/work"],
  ["POST", "/api/v1/me/recents"],
  ["GET", "/api/v1/usage/page/a"],
  ["GET", "/api/v1/questions/summary?x=1"],
  ["GET", "/api/v1/questions"],
  ["GET", "/api/v1/me/home"],
])("%s %s waits", (method, url) => {
  expect(waits(method, `http://localhost${url}`)).toBe(true);
});

it.each([
  ["GET", "/api/v1/me"],
  ["GET", "/api/v1/shell"],
  ["GET", "/api/v1/pages/a"],
  ["POST", "/api/v1/pages/a/read"],
  ["GET", "/api/v1/cache"],
  ["GET", "/api/v1/records/order"],
  ["GET", "/api/v1/records/annotation?narrow.x=1"],
  ["GET", "/api/v1/me/savedx"],
  ["POST", "/api/v1/me/saved"],
  ["GET", "/api/auth/impersonation/context"],
])("%s %s goes at once", (method, url) => {
  expect(waits(method, `http://localhost${url}`)).toBe(false);
});

it("opens at once away from a page and on an export render", async () => {
  await firstFigure();
  at("/pages/a?export=pdf");
  await firstFigure();
});

it("holds a page's later calls until the first figure is measured", async () => {
  at("/pages/a");
  let opened = false;
  const gate = firstFigure().then(() => (opened = true));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(opened).toBe(false);
  performance.measure("mb:first-figure", { start: 0, end: 1 });
  await gate;
  expect(opened).toBe(true);
});

it("opens once the read is done, before any figure", async () => {
  at("/pages/a");
  let opened = false;
  const gate = firstFigure().then(() => (opened = true));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(opened).toBe(false);
  performance.measure("mb:read-done", { start: 0, end: 1 });
  await gate;
  expect(opened).toBe(true);
});

it("opens at a navigation inside the app", async () => {
  at("/pages/a");
  const gate = firstFigure();
  performance.mark("mb:navigation");
  await gate;
});

it("opens after the cap when no figure comes", async () => {
  vi.useFakeTimers();
  at("/pages/a");
  let opened = false;
  const gate = firstFigure().then(() => (opened = true));
  await vi.advanceTimersByTimeAsync(WAIT_CAP_MS - 1);
  expect(opened).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await gate;
  expect(opened).toBe(true);
});

it("delays only the calls that wait, and changes none", async () => {
  const { promise: opened, resolve: open } = Promise.withResolvers<undefined>();
  const { onRequest } = afterFirstFigure(opened);
  if (onRequest === undefined) throw new Error("no onRequest");
  const call = (method: string, path: string) =>
    onRequest({
      request: new Request(`http://localhost${path}`, { method }),
    } as Parameters<typeof onRequest>[0]);
  expect(await call("GET", "/api/v1/me")).toBeUndefined();
  let sent = false;
  const later = Promise.resolve(call("GET", "/api/v1/questions")).then(
    (changed) => {
      sent = true;
      return changed;
    },
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(sent).toBe(false);
  open(undefined);
  expect(await later).toBeUndefined();
});
