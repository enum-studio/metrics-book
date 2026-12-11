// Where the stack runs and who this app is. Set VITE_METRICS_BOOK_URL for a
// deployed stack; the default is the local stack `MB_DEV_PORT=8787 mb dev up`
// starts.
export const STACK = new URL(
  import.meta.env.VITE_METRICS_BOOK_URL ?? "http://localhost:8787",
);

// apps.yml in this folder declares the app `custom_frontend`, for a reader to
// copy into their project's access/apps.yml; its OAuth client is
// `app:custom_frontend`.
export const CLIENT_ID = "app:custom_frontend";

// Exactly one of the app's declared redirect_uris: the server compares them
// byte for byte. vite.config.ts serves the app on this port.
export const REDIRECT_URI =
  import.meta.env.VITE_REDIRECT_URI ?? "http://localhost:5173/callback";

// What the app asks the person to allow: read metrics, read who they are
// (GET /api/v1/me) and refresh without sending them back to sign in.
export const SCOPES = "metrics:read profile offline_access";
