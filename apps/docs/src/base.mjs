// Where the docs are served: /docs, or /docs/<version> for a released
// version's build (MB_DOCS_BASE). astro.config.mjs and every page that
// writes its own links read it here, never from the BASE_URL Astro sets on
// import.meta.env: in Astro's server code a BASE_URL environment variable
// overrides that, and Vitest sets BASE_URL=/ for every process it starts, so
// the api's docs test built llms.txt with links that had lost /docs.

/** The configured base, as astro.config.mjs gives it to Astro. */
export function configuredBase(env = process.env) {
  return env.MB_DOCS_BASE ?? "/docs";
}

/** The base without a trailing slash, for joining paths: /docs or /docs/0.1. */
export function docsBase(env = process.env) {
  return configuredBase(env).replace(/\/+$/, "");
}
