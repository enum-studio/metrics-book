// Stands in for a file such as apps/api/src/auth/cimd.ts. The rule's `paths:`
// block (apps/**, minus the tests) is not applied by `semgrep --test`.

// ruleid: no-guarded-fetch-seams-outside-tests
const local = createGuardedFetch({ dial });

// ruleid: no-guarded-fetch-seams-outside-tests
const trusting = createGuardedFetch(options);

// ok: no-guarded-fetch-seams-outside-tests
export const guardedFetch = createGuardedFetch();

// ok: no-guarded-fetch-seams-outside-tests
const document = await guardedFetch("https://example.com/client.json");
