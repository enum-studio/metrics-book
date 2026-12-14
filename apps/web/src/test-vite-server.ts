import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Plugin } from "vite";

/**
 * A Vite dev server for one browser test, on a free loopback port, with a
 * dependency cache of its own.
 *
 * Each test's plugin gives its server its own config hash, so servers that
 * share `node_modules/.vite` each optimize the dependencies again and swap
 * the shared `deps` folder under the others. A page that loads during a swap
 * gets 504 "Outdated Optimize Dep", its module never runs, and the test waits
 * until it times out. Only a test run with several such servers, or another
 * Vite process, at the same time hits it.
 */
export async function startTestVite(
  plugin: Plugin,
): Promise<{ origin: string; close: () => Promise<void> }> {
  const cacheDir = await mkdtemp(join(tmpdir(), "mb-test-vite-"));
  let server: Awaited<ReturnType<typeof createServer>> | undefined;
  const close = async () => {
    try {
      await server?.close();
    } finally {
      // Vite can still be writing its last dependency when it has closed.
      await rm(cacheDir, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 100,
      });
    }
  };
  try {
    server = await createServer({
      cacheDir,
      logLevel: "error",
      server: { host: "127.0.0.1", port: 0 },
      plugins: [plugin],
    });
    await server.listen();
    const address = server.httpServer?.address();
    if (!address || typeof address === "string")
      throw new Error(`No listener for ${plugin.name}`);
    return { origin: `http://127.0.0.1:${String(address.port)}`, close };
  } catch (error) {
    await close();
    throw error;
  }
}
