import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A throwaway certificate for these names, trusted only by a fetcher given it as `ca`. Needs openssl. */
export function generateCertificate(names: readonly string[]): {
  key: string;
  cert: string;
} {
  const directory = mkdtempSync(join(tmpdir(), "mb-cert-"));
  const [keyPath, certPath] = [
    join(directory, "key.pem"),
    join(directory, "cert.pem"),
  ];
  try {
    const request =
      "req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1";
    const alternatives = `subjectAltName=${names.map((name) => `DNS:${name}`).join(",")}`;
    const subject = ["-subj", `/CN=${names[0] ?? "test"}`];
    const output = ["-keyout", keyPath, "-out", certPath];
    execFileSync(
      "openssl",
      [...request.split(" "), ...subject, "-addext", alternatives, ...output],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    return {
      key: readFileSync(keyPath, "utf8"),
      cert: readFileSync(certPath, "utf8"),
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
