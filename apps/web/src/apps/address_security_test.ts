import { describe, expect, it } from "vitest";
import {
  appAddress,
  drawableOrigin,
  keyAddress,
  localOrigin,
  openedApp,
  shellAddress,
} from "./address";

describe("the path of an app", () => {
  it.each([
    ["a dot segment", "/orders/../admin"],
    ["a dot segment at the end", "/orders/.."],
    ["one dot", "/./orders"],
    ["encoded dots", "/orders/%2e%2e/admin"],
    ["half encoded dots", "/orders/.%2E/admin"],
    ["dots encoded twice", "/orders/%252e%252e/admin"],
    ["dots encoded three times", "/orders/%25252e%25252e/admin"],
    ["dots behind an encoded slash", "/orders/..%2fadmin"],
    ["dots and slash encoded", "/orders%2f%2e%2e%2fadmin"],
    ["two slashes, which name another host", "//evil.example/orders"],
    ["two slashes further in", "/orders//17"],
    ["encoded slashes", "/%2fevil.example"],
    ["encoded slashes together", "/orders/%2F%2Fevil.example"],
    ["slashes encoded twice", "/orders/%252F%252Fevil.example"],
    ["a backslash", "/\\evil.example"],
    ["an encoded backslash", "/%5cevil.example"],
    ["a backslash encoded twice", "/%255cevil.example"],
    ["a line break", "/orders\n/17"],
    ["an encoded line break", "/orders%0d%0aX: 1"],
    ["an encoded zero byte", "/orders%00"],
    ["a control character of two bytes", "/orders\u0085"],
    ["the same, encoded", "/orders%C2%85"],
    ["a tab, which a browser drops", "/or\tders"],
    ["a space", "/orders 17"],
    ["a control character in the query", "/orders?a=\u0000"],
    ["a fragment", "/orders#token"],
    ["another host", "https://evil.example/orders"],
    ["a script", "javascript:alert(1)"],
    ["no slash first", "orders"],
    ["a user name", "@evil.example/orders"],
    ["nothing", ""],
    ["a lone percent sign", "/orders/100%"],
    ["half an escape", "/orders/%2"],
    ["bytes that are no text", "/orders/%ff"],
    ["half a character", "/orders/\ud800"],
    ["an endless address", `/${"a".repeat(3000)}`],
    ["no text at all", ["/orders"]],
  ])("refuses %s", (_what, path) => {
    expect(appAddress(path)).toBeNull();
  });

  it.each([
    "/",
    "/orders",
    "/orders/17",
    "/orders/v1.2",
    "/orders/...",
    "/orders/A%2F1",
    "/orders/caf%C3%A9",
    "/orders/50%25",
    "/orders/new?sku=A-1&size=1.0&back=%2F%2Fx",
    "/?view=late",
  ])("opens %s as it is written", (path) => {
    expect(appAddress(path)).toBe(path);
  });
});

it("reads the app and its path from our address, and writes it back", () => {
  expect(openedApp("/apps/purchasing")).toEqual({
    name: "purchasing",
    address: "/",
  });
  expect(openedApp("/apps/purchasing?view=late")).toEqual({
    name: "purchasing",
    address: "/?view=late",
  });
  expect(openedApp("/apps/purchasing/orders/17?a=1.0")).toEqual({
    name: "purchasing",
    address: "/orders/17?a=1.0",
  });
  expect(openedApp("/apps/purchasing/%2e%2e/x")).toEqual({
    name: "purchasing",
    address: null,
  });
  for (const other of ["/", "/pages/apps/x", "/apps/", "/apps/A%2Fb/x"])
    expect(openedApp(other)).toBeUndefined();
  for (const address of ["/", "/?a=1", "/orders", "/orders/17?a=1"])
    expect(openedApp(shellAddress("purchasing", address))?.address).toBe(
      address,
    );
});

it("draws no app from our own host, whatever its port, nor over plain http", () => {
  const own = new URL("https://metrics.example.com/apps/purchasing");
  expect(drawableOrigin("https://purchasing.example.com", own)).toBe(true);
  expect(drawableOrigin("https://purchasing.example.com:8443", own)).toBe(true);
  for (const origin of [
    "https://metrics.example.com",
    "https://metrics.example.com:8443",
    "http://purchasing.example.com",
    "https://purchasing.example.com/",
    "https://purchasing.example.com/orders",
    "https://a@purchasing.example.com",
    "data:text/html,x",
    "null",
    "*",
    "",
  ])
    expect(drawableOrigin(origin, own), origin).toBe(false);
  const developer = new URL("http://localhost:3000/");
  expect(drawableOrigin("http://purchasing.localhost:5174", developer)).toBe(
    true,
  );
  expect(drawableOrigin("http://localhost:5174", developer)).toBe(false);
});

// What it says to the person who builds names an mb command, which a deployed
// stack must never show.
describe("an app on the developer's own machine", () => {
  it.each([
    ["http://purchasing.localhost:5174", true],
    ["http://localhost:5174", true],
    ["https://purchasing.example.com", false],
    ["http://purchasing.example.com", false],
    ["http://purchasing.localhost.example.com", false],
    ["https://purchasing.localhost", false],
    ["not an address", false],
  ])("%s", (origin, local) => {
    expect(localOrigin(origin)).toBe(local);
  });
});

it("writes a row's key as one segment of an entry, and none that moves the path", () => {
  const written = (key: string, path = "/orders/{key}") =>
    keyAddress("purchasing", path, key);
  expect(written("PO 1/(a)'")).toBe(
    "/apps/purchasing/orders/PO%201%2F%28a%29%27",
  );
  for (const key of ["", ".", "..", "a/../b", "%2e%2e", "/a", "a\\b", "\ud800"])
    expect(written(key), key).toBeNull();
  // In the query a key is data, so it may hold what a path may not.
  expect(written("..", "/orders?id={key}")).toBe(
    "/apps/purchasing/orders?id=..",
  );
  expect(written("a".repeat(3000))).toBeNull();
  expect(written("PO-1", "/orders")).toBeNull();
});
