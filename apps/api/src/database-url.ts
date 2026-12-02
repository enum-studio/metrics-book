import { parse } from "pg-connection-string";

type Environment = Record<string, string | undefined>;

/** Preserve the URL as written so pg receives the same options we checked. */
export function readDatabaseUrl(
  environment: Environment,
  name: string,
): string {
  const value = environment[name];
  if (value === undefined || value === "")
    throw new Error(`${name} is not set`);
  if (!URL.canParse(value)) throw new Error(`${name} is not a URL`);
  const url = new URL(value);
  if (!["postgres:", "postgresql:"].includes(url.protocol))
    throw new Error(`${name} must be a postgres:// or postgresql:// URL`);
  const allowed = (environment.DATABASE_ALLOWED_HOSTS ?? "postgres")
    .split(",")
    .map((host) => host.trim().toLowerCase());
  if (!allowed.every(isTcpHost))
    throw new Error(
      "DATABASE_ALLOWED_HOSTS must list TCP host names or IP addresses separated by commas",
    );
  const refusal = `${name} must use a single TCP host in DATABASE_ALLOWED_HOSTS`;
  // Nested connection strings would let pg parse a second destination.
  if (url.searchParams.has("connectionString")) throw new Error(refusal);
  let host: string | null;
  try {
    // Use pg's parser: query parameters override the authority, including host.
    host = parse(value).host;
  } catch {
    // Parser errors can carry a URL, password or filesystem path.
    throw new Error(
      `${name} could not be parsed (check its percent-encoding and ssl* options)`,
    );
  }
  if (
    host === null ||
    !isTcpHost(host) ||
    !allowed.includes(host.toLowerCase())
  )
    throw new Error(refusal);
  return value;
}

function isTcpHost(host: string): boolean {
  if (/^[a-f0-9:]+$/i.test(host) && host.includes(":"))
    return URL.canParse(`http://[${host}]/`);
  return (
    host.length <= 253 &&
    host
      .split(".")
      .every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
  );
}
