import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

export async function installDocsVersions({
  manifest,
  distDocs,
  fetchFn = fetch,
  tar = "tar",
}) {
  for (const { version, url, sha256 } of manifest) {
    if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) {
      throw new Error(`Invalid docs version: ${version}`);
    }
    const address = new URL(url);
    if (
      address.protocol !== "https:" ||
      address.hostname !== "github.com" ||
      !address.pathname.startsWith(
        "/enum-studio/metrics-book/releases/download/",
      )
    ) {
      throw new Error(`Invalid docs URL for ${version}: ${url}`);
    }
    const response = await fetchFn(url);
    if (!response.ok)
      throw new Error(
        `Docs ${version} download failed: HTTP ${response.status}`,
      );
    const bytes = Buffer.from(await response.arrayBuffer());
    const actual = createHash("sha256").update(bytes).digest("hex");
    if (actual !== sha256) {
      throw new Error(
        `Docs ${version} SHA-256: expected ${sha256}, got ${actual}`,
      );
    }
    await mkdir(distDocs, { recursive: true });
    // Stage beside the destination so the final rename stays on one filesystem.
    const temporary = await mkdtemp(join(distDocs, ".docs-"));
    try {
      const archive = join(temporary, "docs.tar.gz");
      await writeFile(archive, bytes);
      const listing = execFileSync(tar, ["-tvzf", archive], {
        encoding: "utf8",
      });
      const names = execFileSync(tar, ["-tzf", archive], { encoding: "utf8" });
      if (
        listing
          .trimEnd()
          .split("\n")
          .some((line) => !/^[d-]/.test(line)) ||
        names
          .trimEnd()
          .split("\n")
          .some((name) => isAbsolute(name) || name.split("/").includes(".."))
      ) {
        throw new Error(`Unsafe archive for docs ${version}`);
      }
      const extracted = join(temporary, "extracted");
      await mkdir(extracted);
      execFileSync(tar, ["-xzf", archive, "--no-same-owner", "-C", extracted]);
      await rename(extracted, join(distDocs, version));
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }
}
