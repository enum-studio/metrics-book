import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { createAuthMiddleware } from "better-auth/api";
import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import { expect, it } from "vitest";
import { plainCookieHeader, plainCookies } from "./cookie-header.js";

const PREFIX = "__Host-better-auth";
const SESSION = `${PREFIX}.session_token`;
const plain = (header: string) => plainCookies(header, PREFIX);

it("keeps every cookie whose name is one, and trims space and tab alone", () => {
  expect(plain(`theme=dark; ${SESSION}=a.b%3D`)).toBe(
    `theme=dark; ${SESSION}=a.b%3D`,
  );
  expect(plain(` \ttheme = dark ;\t${SESSION}\t=a `)).toBe(
    `theme=dark; ${SESSION}=a`,
  );
  // Another program's cookies on this host are its own affair.
  expect(plain('one="a b"; one=2; =x; bare; a=b=c; rate=5%')).toBe(
    'one="a b"; one=2; a=b=c; rate=5%',
  );
});

// Everything JavaScript's trim() takes from a name that a header can hold, and more.
it.each(["\u00a0", "\v", "\f", "\ufeff", "\u2028", "\u3000", "\u0085", "\0"])(
  "drops a name with %j beside it, for each cookie of ours",
  (blank) => {
    for (const name of ["session_token", "admin_session", "state"].map(
      (each) => `${PREFIX}.${each}`,
    ))
      for (const planted of [
        `${blank}${name}=theirs`,
        ` ${blank} ${name}=theirs`,
        `${name}${blank}=theirs`,
        `${name} ${blank} =theirs`,
      ]) {
        expect(plain(`${planted}; ${name}=ours`)).toBe(`${name}=ours`);
        expect(plain(`${name}=ours;${planted}`)).toBe(`${name}=ours`);
        expect(plain(planted)).toBe("");
      }
  },
);

it("takes no cookie of ours when one is there twice or holds what we never write", () => {
  for (const unsure of [
    `${SESSION}=one; ${SESSION}=two`,
    `${SESSION}=one; ${SESSION}\t=one`,
    `${PREFIX}.state=a; ${PREFIX}.state=b; ${SESSION}=one`,
    `${SESSION}="`,
    `${SESSION}="one`,
    `${SESSION}=one"`,
    `${SESSION}="o"ne"`,
    `${SESSION}=""one""`,
    `${SESSION}="one two"`,
    // A pair of quotes makes no second cookie of it.
    `${SESSION}="one"; ${SESSION}=one`,
    `${SESSION}=one; ${SESSION}="two"`,
    `${SESSION}=one\u00a0`,
    `${SESSION}=one\\`,
    // decodeURIComponent throws on each, and the parsers go on differently.
    `${SESSION}=one%`,
    `${SESSION}=one%2`,
    `${SESSION}=one%41%`,
    `${SESSION}=%zz`,
    `${SESSION}=one%FF`,
    `${SESSION}=%ED%A0%80`,
    `${SESSION}="one%"`,
    `${PREFIX}.state=%; ${SESSION}=one`,
  ])
    expect(plain(`theme=dark; ${unsure}`), unsure).toBe("theme=dark");
});

it("takes the one pair of quotes RFC 6265 allows off a value of ours, and off no other's", () => {
  expect(plain(`one="two"; ${SESSION}="a.b%3D"`)).toBe(
    `one="two"; ${SESSION}=a.b%3D`,
  );
  expect(plain(`${SESSION} = "a" ;${PREFIX}.state=""`)).toBe(
    `${SESSION}=a; ${PREFIX}.state=`,
  );
  // The name is as exact as before.
  expect(plain(`\u00a0${SESSION}="theirs"; ${SESSION}="ours"`)).toBe(
    `${SESSION}=ours`,
  );
  expect(plain(`"${SESSION}"="theirs"`)).toBe("");
});

it("keeps every copy of the known device's cookie, which is read by its signature", () => {
  const secure = "__Secure-better-auth.password_device";
  expect(plain(`${secure}=a; ${secure}=b; ${SESSION}=c`)).toBe(
    `${secure}=a; ${secure}=b; ${SESSION}=c`,
  );
  const local = "better-auth-3000.password_device";
  expect(plainCookies(`${local}=a; ${local}=b`, "better-auth-3000")).toBe(
    `${local}=a; ${local}=b`,
  );
});

it("reads a header of nothing but blanks in time that grows with its length", () => {
  const started = performance.now();
  plain(`${" ".repeat(100_000)}x${" ".repeat(100_000)}=y`);
  expect(performance.now() - started).toBeLessThan(1_000);
});

it("gives both parsers the same cookies on a request from the wire, body and all", async () => {
  // Better Auth's own reading of a request, as every endpoint of it does it.
  const theirs = createAuthMiddleware((ctx) =>
    Promise.resolve(ctx.getCookie(SESSION)),
  );
  const app = new Hono();
  app.use(plainCookieHeader(new URL("https://metrics.example.com")));
  app.post("/", async (c) =>
    c.json({
      hono: getCookie(c, SESSION) ?? null,
      betterAuth: (await theirs({ headers: c.req.raw.headers })) ?? null,
      raw: new Request(c.req.raw.clone()).headers.get("cookie"),
      body: await c.req.raw.text(),
    }),
  );
  const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
  try {
    await new Promise((resolve) => server.once("listening", resolve));
    const { port } = server.address() as AddressInfo;
    const send = (cookie: string) =>
      new Promise<unknown>((resolve, reject) => {
        const sent = request(
          { port, host: "127.0.0.1", method: "POST", headers: { cookie } },
          (response) => {
            let text = "";
            response.setEncoding("utf8");
            response.on("data", (chunk: string) => (text += chunk));
            response.on("end", () => {
              resolve(JSON.parse(text));
            });
          },
        );
        sent.on("error", reject);
        sent.end("the body");
      });
    // Node writes a header's characters as single bytes: this one is 0xA0.
    expect(await send(`\u00a0${SESSION}=theirs; ${SESSION}=ours`)).toEqual({
      hono: "ours",
      betterAuth: "ours",
      raw: `${SESSION}=ours`,
      body: "the body",
    });
    expect(await send(`\u00a0${SESSION}=theirs`)).toEqual({
      hono: null,
      betterAuth: null,
      raw: null,
      body: "the body",
    });
  } finally {
    server.close();
  }
});
