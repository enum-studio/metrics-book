# @metrics-book/client

The typed client of Metrics Book's `/api/v1` contract: the types of every route, an [`openapi-fetch`](https://openapi-ts.dev/openapi-fetch/) client over them, and the API's refusals as an `ApiError` you can show a person. Metrics Book's own web app calls the API through this package and nothing else.

Each release of Metrics Book publishes this package at the same version. Its types are generated from `apps/api/openapi.json` of that version, the document a running stack also serves at `GET /api/v1/openapi.json`. Install the version of the stack you call.

```sh
npm install --save-exact @metrics-book/client@"$STACK_VERSION"
```

Before 1.0 the contract can change in any release. Each release's notes list every removed or changed operation.

## Call as a declared app or a service account

Pass `token`, a function that returns the current access token. It is called and awaited before every request, so it can return a refreshed token. The request carries `Authorization: Bearer <token>` and never a cookie (`credentials: "omit"`). `createApi` throws if `baseUrl` is not `https`, except plain `http` to `localhost`, `127.0.0.1` or `[::1]` for development, so a token never travels in the clear. If your `token` function throws, `read()` throws that same error, not an `ApiError`.

```ts
import { createApi, read } from "@metrics-book/client";

const api = createApi({
  baseUrl: "https://metrics.example.com",
  token: async () => session.accessToken(), // yours: refresh it here when it is due
});

const me = await read(api.GET("/api/v1/me"));
const metric = await read(
  api.GET("/api/v1/metrics/{name}", {
    params: { path: { name: "net_sales" } },
  }),
);
```

Signing a person in is your frontend's job: the authorization code flow with PKCE and its refresh, as [Build your own frontend](https://metricsbook.io/docs/guides/build-your-own-frontend/) describes. A service account's token comes from its key, on your server.

## Call from the stack's own pages

Without `token`, the client sends the session cookie (`credentials: "include"`). That is how the web app the stack serves calls it, same origin, with `baseUrl: ""`.

## Read an answer or a refusal

`read` returns the data of a call that succeeded and throws an `ApiError` otherwise:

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
  error.status; // 404, or 0 when no answer came
  error.kind; // the API's code, such as "not_found"; "unreachable" or "unknown"
  error.message; // a sentence a person can read
  error.detail; // field, value, rule and the suggestion that would pass
  error.retryAfter; // seconds, when the API said to wait
}
```

`failed(status, body)` turns any body the API answered with into the same `ApiError`. The types are exported as `paths`, `components` and `operations`, such as `components["schemas"]["WarehouseResourceProvider"]`.

## In the Metrics Book repository

`src/schema.d.ts` is generated: run `pnpm --filter @metrics-book/client gen:api` after the OpenAPI document changes, and `gen:api --check` to see that it is current. `pnpm --filter @metrics-book/web gen:api` runs the same command.

The web app imports this package's TypeScript source, with no build step first. The repository's `package.json` points `exports` at `src/`, and `publishConfig.exports` points the published one at `dist/`: `pnpm pack` swaps them, so the tarball npm publishes holds only the compiled `dist/`. That keeps Vite, Vitest and TypeScript in `apps/web` on their defaults, as with `@metrics-book/charts`. `src/package.test.ts` packs the tarball, installs it in a folder outside the workspace and imports and type-checks it there.
