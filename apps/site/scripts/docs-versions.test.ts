import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import { installDocsVersions } from "./docs-versions.mjs";

const state = fileURLToPath(
  new URL("../../../.metrics_book/state/", import.meta.url),
);
fs.mkdirSync(state, { recursive: true });
const folders: string[] = [];
afterEach(() => {
  folders.splice(0).forEach((folder) => {
    fs.rmSync(folder, { recursive: true, force: true });
  });
});

function fixture(kind = "file") {
  const folder = fs.mkdtempSync(join(state, "docs-versions-"));
  folders.push(folder);
  const source = join(folder, "source");
  fs.mkdirSync(source);
  if (kind === "symlink")
    fs.symlinkSync("/etc/passwd", join(source, "index.html"));
  else fs.writeFileSync(join(source, "index.html"), "archived docs");
  const tarball = join(folder, "docs.tar.gz");
  const members = ["-C", source, "index.html"];
  execFileSync("tar", ["--format=ustar", "-czf", tarball, ...members]);
  let bytes = fs.readFileSync(tarball);
  if (kind === "traversal" || kind === "absolute") {
    const contents = gunzipSync(bytes);
    contents.fill(0, 0, 100);
    contents.write(kind === "absolute" ? "/evil" : "../evil");
    contents.fill(32, 148, 156);
    const checksum = contents
      .subarray(0, 512)
      .reduce((sum, byte) => sum + byte, 0);
    contents.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148);
    bytes = gzipSync(contents);
  }
  const entry = {
    version: "0.1.0",
    url: "https://github.com/enum-studio/metrics-book/releases/download/v0.1.0/docs.tar.gz",
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
  const fetchFn = vi.fn<typeof fetch>(() =>
    Promise.resolve(new Response(new Uint8Array(bytes))),
  );
  return { entry, fetchFn, distDocs: join(folder, "dist/docs") };
}

it("installs a verified archive under its version", async () => {
  const { entry, ...options } = fixture();
  await installDocsVersions({ manifest: [entry], ...options });
  expect(
    fs.readFileSync(join(options.distDocs, "0.1.0/index.html"), "utf8"),
  ).toBe("archived docs");
});

it("refuses a wrong hash and names the version and both hashes", async () => {
  const { entry, ...options } = fixture();
  const actual = entry.sha256;
  entry.sha256 = "0".repeat(64);
  await expect(
    installDocsVersions({ manifest: [entry], ...options }),
  ).rejects.toThrow(new RegExp(`0\\.1\\.0.*${entry.sha256}.*${actual}`));
});

it.each(["traversal", "absolute", "symlink"])(
  "refuses a %s archive",
  async (kind) => {
    const { entry, ...options } = fixture(kind);
    await expect(
      installDocsVersions({ manifest: [entry], ...options }),
    ).rejects.toThrow(/unsafe archive/i);
  },
);

it.each([
  "http://github.com/enum-studio/metrics-book/releases/download/v0.1.0/docs.tar.gz",
  "https://example.com/enum-studio/metrics-book/releases/download/v0.1.0/docs.tar.gz",
  "https://github.com/other/repo/docs.tar.gz",
])("refuses an unapproved URL: %s", async (url) => {
  const { entry, ...options } = fixture();
  await expect(
    installDocsVersions({ manifest: [{ ...entry, url }], ...options }),
  ).rejects.toThrow(/url/i);
  expect(options.fetchFn).not.toHaveBeenCalled();
});

it("refuses a version that could escape its destination", async () => {
  const { entry, ...options } = fixture();
  await expect(
    installDocsVersions({
      manifest: [{ ...entry, version: "../evil" }],
      ...options,
    }),
  ).rejects.toThrow(/version/i);
  expect(options.fetchFn).not.toHaveBeenCalled();
});

it("makes no request for an empty manifest", async () => {
  const { fetchFn, distDocs } = fixture();
  await installDocsVersions({ manifest: [], fetchFn, distDocs });
  expect(fetchFn).not.toHaveBeenCalled();
});
