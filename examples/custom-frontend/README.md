# A custom frontend for Metrics Book

A small Vite and TypeScript app that signs a person in to a Metrics Book stack as the declared app `custom_frontend`, shows who signed in and one metric's value, and signs out by revoking its grant.

Run it against a stack on your machine. First declare the app: copy `apps.yml` from this folder into the `access/apps.yml` of the project the stack runs (in the core's checkout, `examples/ecommerce/access/apps.yml`). Its plain http addresses are for a local stack only, so keep that change out of any project you deploy. Then:

```sh
pnpm install
MB_DEV_PORT=8787 uv run mb dev up
pnpm --dir examples/custom-frontend dev
```

Then open `http://localhost:5173`. The [Build your own frontend](https://metricsbook.io/docs/guides/build-your-own-frontend/) guide walks through each step and is the reference for the flow.

| File | What it shows |
| --- | --- |
| `apps.yml` | The declaration to copy into a project's `access/apps.yml` |
| `src/auth.ts` | Discovery, PKCE, tokens in memory, one refresh at a time, sign-out by revocation |
| `src/main.ts` | `@metrics-book/client` with a `token` function, `GET /api/v1/me` and one query |
| `src/config.ts` | The stack's address, the app's client id, its redirect URI and scopes |

To copy it into a repository of your own, replace `workspace:*` in `package.json` with the exact `@metrics-book/client` version of your stack, the `core` pin in its `stack.yml`.
