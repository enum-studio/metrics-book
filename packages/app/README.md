# @metrics-book/app

For an app with its own backend that opens inside Metrics Book. It has two parts: the check of who is asking, for the app's server, and the calls to the Metrics Book page around it, for the app's page. The [starter](https://github.com/enum-studio/metrics-book/tree/main/examples/app-starter) uses both, and [the guide](https://metricsbook.io/docs/guides/apps-with-a-backend/) explains the app's file.

## On the server

```ts
import { metricsBook, need, Refused } from "@metrics-book/app/server";

// Once, when the server starts.
const { person } = metricsBook({
  stack: "https://metrics.example.com", // your Metrics Book
  origin: "https://purchasing.example.com", // `origin` in apps/purchasing.yml
});

export async function handle(request: Request): Promise<Response> {
  try {
    const who = await person(request);
    need(who, "edit_orders");
    return Response.json(await saveOrder(request, who.id));
  } catch (error) {
    if (error instanceof Refused) return error.response();
    throw error;
  }
}
```

Call both on every request that reads or changes something. `person` takes a web `Request` or a Node `IncomingMessage`. It returns `id`, `email`, `name`, `permissions`, `attributes` and `visit`.

A refusal is JSON with one shape: `{"error", "message", "permission"}`, the last one only for `missing_permission`.

| `error` | Status | When |
| --- | --- | --- |
| `invalid_token` | 401 | No token, or one that is wrong or old |
| `missing_permission` | 403 | The person does not hold `permission` |
| `keys_unavailable` | 503 | The public keys of Metrics Book cannot be read. Nobody is let in |

## On the page

```ts
import { connect } from "@metrics-book/app/browser";

// At the top of the page's first module script, before any await.
const mb = connect({ stack: "https://metrics.example.com" });

mb.on("theme", showTheme);
const { theme, language, path, permissions } = await mb.ready;

const orders = await mb.fetch("/api/orders"); // with a fresh token
if (await mb.can("edit_orders")) drawButton();
```

| Call | What it does |
| --- | --- |
| `mb.fetch(url, init)` | `fetch` with the person's token, to the page's own origin only. A redirect is an error |
| `mb.can(permission)` | Whether to draw a button. The server still refuses with `need` |
| `mb.title(text)`, `mb.path(path)` | The title and the address in Metrics Book, as the person moves |
| `mb.unsaved(true)` | Metrics Book asks before the person leaves |
| `mb.notice(text)` | A short message under the app's name |
| `mb.open(key, page)` | Opens a page listed under `links`, on the person's own press. `null` for a page without a key |
| `mb.records(type, keys)` | Reads a record type listed under `records` |
| `mb.token()` | The token itself, for a call `mb.fetch` cannot make |
| `mb.on(name, listener)` | Later changes of `theme`, `path` and `permissions`. Returns the function that stops it |

A refused call throws `CallRefused` with a stable `code`. `mb.action`, `actions`, `sent`, `read`, `recordList`, `format`, `change` and `metricName` are named by the contract and always refuse with `not_available` in this version.

Metrics Book hands out up to five tokens at once and then one a second. Calls made at the same moment share one, so load a screen with one call or with several together, not one after the other.

## In another language

`@metrics-book/app/vectors.json` holds public keys and tokens: some to accept and many to refuse, such as an expired one, one for another app and one with `alg: none`. Run your own check against it. Each token is its three `parts` joined with a dot. The guide shows the whole check in Python.

## In the Metrics Book repository

`pnpm --dir packages/app gen:vectors` writes `vectors.json` again with new keys. It throws the private ones away. Run it only to add a case.
