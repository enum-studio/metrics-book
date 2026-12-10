# @metrics-book/client

The typed client of Metrics Book's `/api/v1` contract, for your own frontend or a server. It holds the types of every route, an [`openapi-fetch`](https://openapi-ts.dev/openapi-fetch/) client over them, and the API's refusals as an `ApiError` you can show a person. Metrics Book's own web app calls the API through this package and nothing else.

Published from 0.5.0. Each release of Metrics Book publishes this package at the same version, and its types come from the OpenAPI document of that version, the one a running stack serves at `GET /api/v1/openapi.json`. Install the version of the stack you call. Before 1.0 the contract can change in any release; each release's notes list every removed or changed operation.

```sh
npm install --save-exact @metrics-book/client@"$STACK_VERSION"
```

The full walk-through, from declaring your app to the sign-in flow, is [Build your own frontend](https://metricsbook.io/docs/guides/build-your-own-frontend/).

## Call as a declared app or a service account

Pass `token`, a function that returns the current access token. It is called and awaited before every request, so it can return a refreshed token. The request carries `Authorization: Bearer <token>` and never a cookie. `createApi` throws if `baseUrl` is not `https`, except plain `http` to `localhost`, `127.0.0.1` or `[::1]` for development, so a token never travels in the clear. If your `token` function throws, `read()` throws that same error, not an `ApiError`.

A declared app's token holds `profile`, `offline_access` and `metrics:read`. With them it reads `GET /api/v1/me` (the person's profile, needs `profile`) and the shared read routes the person's roles let them read, the catalog, metrics, pages, reports and queries (needs `metrics:read`). It reads and writes nothing of the person's own: pins, saved items, recents and home choices, read or changed, and alerts, follows and preferences take the person's own sign-in, a browser session or the CLI. A service account's token reads through its roles.

```ts
import { createApi, read } from "@metrics-book/client";

const api = createApi({
  baseUrl: "https://metrics.example.com",
  token: async () => session.accessToken(), // yours: refresh it here when it is due
});

// Who is signed in: an app token holding `profile` may call this.
const me = await read(api.GET("/api/v1/me"));

// A read route: a metric the person's roles let them read.
const metric = await read(
  api.GET("/api/v1/metrics/{name}", {
    params: { path: { name: "net_sales" } },
  }),
);
```

Signing a person in is your frontend's job: the authorization code flow with PKCE and its refresh, as the guide describes. A service account's token comes from its key, on your server.

## Call from the stack's own pages

Without `token`, the client sends the session cookie (`credentials: "include"`). That is how the web app the stack serves calls it, same origin, with `baseUrl: ""`.

## Handle a refusal by its code

`read` returns the data of a call that succeeded and throws an `ApiError` otherwise. Match on `detail.error`, the API's stable code, then follow the suggestion:

```ts
import { ApiError, read } from "@metrics-book/client";

try {
  await read(
    api.GET("/api/v1/metrics/{name}", {
      params: { path: { name: "net_sales" } },
    }),
  );
} catch (error) {
  if (!(error instanceof ApiError)) throw error;
  switch (error.detail?.error) {
    case "metric_not_found":
      // Hidden and missing look the same: search for a metric you can read.
      break;
    case "rate_limited":
      // Wait error.retryAfter seconds, then try again.
      break;
    case undefined:
      // Not one of the API's refusal codes: a token the API refused
      // ("invalid_token"), an answer refused before any route
      // ("origin_refused", "body_too_large", "uri_too_long"), or no answer.
      // error.kind carries that code, or "unreachable" or "unknown".
      break;
    default:
      error.status; // 403, or 0 when no answer came
      error.kind; // the code as a string; "unreachable" or "unknown" with no answer of the API's
      error.message; // a sentence, neutral enough for a server log
      error.detail?.suggestion; // what would pass, when the API said
  }
}
```

`error.detail?.error` is typed as the union of the API's refusal codes (`RefusalCode`), so the compiler checks each `case` against the contract of the version you installed. It is set whenever the answer's `error` is one of those codes, a rate limit's included, and absent otherwise, such as for a sign-in refusal or a proxy's error page; `kind` still carries the code as a string, or "unknown". `isRefusalCode(code)` tells the two apart. `failed(status, body)` turns any body the API answered with into the same `ApiError`.

The package's own sentences (no answer, an answer with no reason, a read-only view) are neutral. Pass your own as `Wording`, the last argument of `read` and `failed`, to speak to your users.

## Generate your own types from the document

The OpenAPI document of the installed version ships in the package, so a generator reads it from `node_modules` with no credential and no running stack:

```sh
npx openapi-typescript "$(node -p 'require.resolve("@metrics-book/client/openapi.json")')" -o schema.d.ts
```

The package's export map names where the file is (`dist/openapi.json` in the tarball), so ask Node for the path rather than writing one. In code, `import document from "@metrics-book/client/openapi.json"` (with `with { type: "json" }`) resolves the same file. The types the package exports, `paths`, `components` and `operations`, are generated from it.

## In the Metrics Book repository

`src/schema.d.ts` and `src/refusal-codes.ts` are generated: run `pnpm --filter @metrics-book/client gen:api` after the OpenAPI document changes, and `gen:api --check` to see that they are current. `pnpm --filter @metrics-book/web gen:api` runs the same command.

The web app imports this package's TypeScript source, with no build step first. The repository's `package.json` points `exports` at `src/`, and `./openapi.json` at a link to `apps/api/openapi.json`, and `publishConfig.exports` points the published one at `dist/`: `pnpm pack` swaps them, so the tarball npm publishes holds only the compiled `dist/`, with `dist/openapi.json` copied from `apps/api/openapi.json` at pack time. That keeps Vite, Vitest and TypeScript in `apps/web` on their defaults, as with `@metrics-book/charts`. `src/package.test.ts` packs the tarball, checks that its `openapi.json` equals the checked-in one, installs it in a folder outside the workspace and imports and type-checks it there.
