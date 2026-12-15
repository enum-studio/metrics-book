import { createHmac, hkdfSync } from "node:crypto";

// What a container may report of one secret to the app database: four
// characters of a token a vendor generated, and a mark that tells whether the
// value changed. The twin of apps/cli/src/metrics_book/secrets/screen_hint.py,
// which says why each rule is there; screen_hint_cases.json beside it holds
// both to the same answers.

const SHOWN = 4;
const MIN_LENGTH = 24;
const MIN_DIFFERENT = 10;
const MIN_PART = 12;
const OWNER = /^(?:SOURCES|DESTINATION|CONNECTION|NOTIFY)__.+?__(.+)$/;
const FORBIDDEN_TEXT = [
  "PASSW",
  "PASSC",
  "PASSP",
  "PWD",
  "PRIVATE",
  "CRED",
  "DSN",
];
const FORBIDDEN_PARTS = new Set(
  (
    "PASS DBPASS USERPASS PW PIN PINCODE AUTH BASICAUTH URL URI JSON PEM CERT " +
    "CONN CONNSTR CONNECTION WEBHOOK USER USERNAME LOGIN EMAIL"
  ).split(" "),
);
const MARK_LABEL = "metrics-book secrets change mark";

/** The word that says the name's value is no vendor token, or null. */
export function forbiddenWord(name: string): string | null {
  const read = OWNER.exec(name)?.[1] ?? name;
  const text = FORBIDDEN_TEXT.find((each) => read.includes(each));
  if (text !== undefined) return text;
  const parts = read.split("_").map((part) => part.replace(/[0-9]+$/, ""));
  return (
    parts.find(
      (part, index) =>
        FORBIDDEN_PARTS.has(part) &&
        !(part === "AUTH" && parts[index + 1] === "TOKEN"),
    ) ?? null
  );
}

/**
 * The value's last four characters, or null, whatever the reason. `last4` is
 * the manifest's `hint: last4`.
 */
export function screenHint(
  name: string,
  value: string,
  last4: boolean,
): string | null {
  if (!last4 || forbiddenWord(name) !== null) return null;
  const tail = value.slice(-8);
  if (
    value.length < MIN_LENGTH ||
    !/^[A-Za-z0-9_.~+/=-]+$/.test(value) ||
    new Set(value).size < MIN_DIFFERENT ||
    !/[0-9]/.test(value) ||
    !/^[A-Za-z0-9]{8}$/.test(tail) ||
    // So the value holds a letter as well as a digit.
    /^[0-9]{8}$/.test(tail) ||
    holdsReadableBase64(value)
  )
    return null;
  return value.slice(-SHOWN);
}

function holdsReadableBase64(value: string): boolean {
  const parts = value.split(".");
  const [header = "", payload = "", signature = ""] = parts;
  // A JWT's header and payload are always readable; its signature never is.
  if (parts.length === 3 && decodesToObject(header) && decodesToObject(payload))
    return decodesToText(signature);
  return parts.some((part) => part.length >= MIN_PART && decodesToText(part));
}

function decodedBase64(text: string): Buffer | null {
  const body = /^([A-Za-z0-9+/_-]+)=*$/.exec(text)?.[1];
  // Node reads both alphabets, and needs no padding.
  return body === undefined || body.length % 4 === 1
    ? null
    : Buffer.from(body, "base64");
}

function decodesToText(text: string): boolean {
  const decoded = decodedBase64(text)?.toString("latin1");
  return (
    decoded !== undefined &&
    /^[\x20-\x7e]*$/.test(decoded.replace(/[\r\n]+$/, ""))
  );
}

function decodesToObject(text: string): boolean {
  const decoded = decodedBase64(text);
  if (decoded === null) return false;
  try {
    const parsed: unknown = JSON.parse(decoded.toString("utf8"));
    return (
      typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    );
  } catch {
    return false;
  }
}

/**
 * 16 bits of an HMAC over the name and the value, so a later report can tell
 * that the value changed. `key` is a secret the container holds and the
 * database does not.
 */
export function changeMark(key: string, name: string, value: string): string {
  const derived = Buffer.from(hkdfSync("sha256", key, "", MARK_LABEL, 32));
  const nameBytes = Buffer.from(name);
  // The name's length first, so no other name and value give the same input.
  const length = Buffer.alloc(4);
  length.writeUInt32BE(nameBytes.length);
  return createHmac("sha256", derived)
    .update(length)
    .update(nameBytes)
    .update(value)
    .digest("hex")
    .slice(0, 4);
}
