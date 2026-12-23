import { QueryClient } from "@tanstack/react-query";
import { afterEach, expect, it } from "vitest";
import { meQuery } from "./account";
import { readShared, writeShared } from "../pages/shared-filters";
import { ApiError } from "./client";
import {
  HOME,
  MAX_RETURN,
  onSessionEnd,
  returnPath,
  signInAddress,
} from "./session-ended";

afterEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, "", "/");
});

it("returns only to a path on this origin", () => {
  for (const path of [
    "/catalog",
    "/catalog/metrics/ecommerce_sales/total_net_sales_excl_vat/values?period=12m",
    "/search?q=net%20sales",
    "/admin/ops?range=7d&measure=disk",
  ])
    expect(returnPath(path), path).toBe(path);
});

it("falls back to the catalog for any hostile return value", () => {
  for (const path of [
    "",
    "catalog",
    "//evil.example/catalog",
    "/\\evil.example",
    "\\\\evil.example",
    "/%5Cevil.example",
    "/%5cevil.example",
    "/%2F%2Fevil.example",
    "/catalog/%2f%2fevil.example",
    "/catalog//evil.example",
    "https://evil.example/catalog",
    "http:/evil.example",
    "javascript:alert(1)",
    "data:text/html,x",
    " /catalog",
    "/\t/evil.example",
    "/catalog\n",
    "/catalog/\r\nset-cookie:x=1",
    "/catalog/a b",
    "/catalog/%zz",
    "/catalog/ä",
  ])
    expect(returnPath(path), JSON.stringify(path)).toBe(HOME);
});

it("falls back to the catalog for a return path longer than 2048 characters", () => {
  const at = (length: number) => `/catalog?q=${"a".repeat(length - 11)}`;
  expect(at(MAX_RETURN)).toHaveLength(2048);
  expect(returnPath(at(MAX_RETURN))).toBe(at(MAX_RETURN));
  expect(returnPath(at(MAX_RETURN + 1))).toBe(HOME);
});

it("addresses sign-in with the session-ended line and the encoded return path", () => {
  expect(signInAddress("/admin/ops?range=7d&measure=disk")).toBe(
    "/sign-in?ended=1&return=%2Fadmin%2Fops%3Frange%3D7d%26measure%3Ddisk",
  );
  expect(signInAddress("//evil.example")).toBe(
    "/sign-in?ended=1&return=%2Fcatalog",
  );
});

const person = {
  kind: "person",
  id: "a",
  name: "Alex",
  email: "alex@example.com",
  may_admin: false,
  access_version: "v1",
  theme: "light",
} as const;
const unauthorized = new ApiError(401, "unauthorized", "Sign in again.");

it("sends a signed-in person to sign-in once, however many queries are refused", () => {
  window.history.replaceState(null, "", "/catalog/datasets");
  const client = new QueryClient();
  client.setQueryData(meQuery.queryKey, person);
  const sent: string[] = [];
  const handle = onSessionEnd(client, (address) => sent.push(address));
  handle(unauthorized);
  handle(unauthorized);
  handle(new ApiError(401, "unauthorized", "Again."));
  expect(sent).toEqual(["/sign-in?ended=1&return=%2Fcatalog%2Fdatasets"]);
});

it("leaves this person's filters out of the address sign-in returns to, and keeps them for this person alone", () => {
  const chosen = { country: ["DK"] };
  window.history.replaceState(
    null,
    "",
    `/pages/sales/overview?country=${encodeURIComponent('["DK"]')}&open=1.0:DK`,
  );
  writeShared(chosen, person.id);
  const client = new QueryClient();
  client.setQueryData(meQuery.queryKey, person);
  const sent: string[] = [];
  onSessionEnd(client, (address) => sent.push(address))(unauthorized);
  expect(sent).toEqual(["/sign-in?ended=1&return=%2Fpages%2Fsales%2Foverview"]);
  expect(readShared("someone-else")).toEqual({});
  expect(readShared(person.id)).toEqual(chosen);
});

it("leaves the anonymous demo, an unknown reader and other refusals where they are", () => {
  const sent: string[] = [];
  const go = (address: string) => sent.push(address);
  const anonymous = new QueryClient();
  anonymous.setQueryData(meQuery.queryKey, {
    ...person,
    kind: "anonymous",
  } as never);
  onSessionEnd(anonymous, go)(unauthorized);
  onSessionEnd(new QueryClient(), go)(unauthorized);
  const signedIn = new QueryClient();
  signedIn.setQueryData(meQuery.queryKey, person);
  const handle = onSessionEnd(signedIn, go);
  handle(new ApiError(403, "forbidden", "No."));
  handle(new ApiError(500, "unknown", "Broke."));
  handle(new TypeError("fetch failed"));
  expect(sent).toEqual([]);
});
