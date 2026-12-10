import { createApi } from "@metrics-book/client";

// The client, its types and its errors are @metrics-book/client, the package
// a custom frontend installs from npm; only the instance is the web app's own.
export * from "@metrics-book/client";

/** The api's own origin, with the session cookie. */
export const api = createApi({ baseUrl: "" });
