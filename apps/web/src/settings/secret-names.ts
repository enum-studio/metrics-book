import { sentence } from "../shell/text";

// A secret's environment variable as a person reads it. The exact name always
// stands beside it, since that is what a person types.

/** How these are written, where `sentence` knows only acronyms of business data. */
const SPELLINGS: Readonly<Record<string, string>> = {
  bigquery: "BigQuery",
  crm: "CRM",
  github: "GitHub",
  hmac: "HMAC",
  json: "JSON",
  jwk: "JWK",
  oidc: "OIDC",
  openai: "OpenAI",
  pgpassword: "Postgres password",
  smtp: "SMTP",
  victoriametrics: "VictoriaMetrics",
};

/** Words that say what a value is, never whose it is. */
const FIELD =
  /^(?:access|account|api|app|auth|bearer|client|consumer|credentials|customer|database|developer|drivername|dsn|email|host|id|json|key|login|password|port|private|public|refresh|role|schema|secret|signing|token|url|user|username|warehouse|webhook)$/u;

/** At least this many alike before a list tells them apart by what differs. */
const ALIKE = 3;

/** SOURCES__SHOP__ACCESS_TOKEN as shop, access, token: its group says it is a pipeline's. */
function wordsOf(name: string) {
  const own = name.replace(/^(?:SOURCES|DESTINATION)__|^DBT_ENV_SECRET_/u, "");
  const words = own
    .toLowerCase()
    .split(/_+/u)
    .filter((word) => word !== "");
  // dlt's own level between a source and its field says nothing.
  return words.filter(
    (word, index) =>
      own === name ||
      word !== "credentials" ||
      index === 0 ||
      index === words.length - 1,
  );
}

/** Words as text. Two letters are a market or an acronym, never a small word. */
const spell = (words: readonly string[]) =>
  sentence(
    words
      .map(
        (word) =>
          SPELLINGS[word] ??
          (/^[a-z]{2}$/u.test(word) ? word.toUpperCase() : word),
      )
      .join(" "),
  );

/** "Shop access token" for SOURCES__SHOP__ACCESS_TOKEN. */
export const secretTitle = (name: string) => spell(wordsOf(name)) || name;

/** "CRM segments" for crm_segments, the name of what uses a secret. */
export const userTitle = (name: string) =>
  sentence(
    name
      .split("_")
      .map((word) => SPELLINGS[word] ?? word)
      .join(" "),
  );

export type Alike = {
  /** What sets this one apart, such as a market: "SE". */
  part: string;
  /** What all of them are: "Bookings password". */
  rest: string;
};

/**
 * The secrets that are one of several alike, such as one login per market:
 * three names or more that differ only in one to three words after the first.
 * None of those words says what kind of value it is, and one of the rest does:
 * else they are the fields of one login. A word they all share belongs to the
 * rest: "Order service", never "Service SE".
 */
export function alikeSecrets(
  names: readonly string[],
): ReadonlyMap<string, Alike> {
  const ways = names.flatMap((name) => {
    const words = wordsOf(name);
    return words.flatMap((_word, start) =>
      [1, 2, 3].flatMap((length) => {
        const part = words.slice(start, start + length);
        if (
          start === 0 ||
          part.length < length ||
          part.some((word) => FIELD.test(word))
        )
          return [];
        const [before, after] = [
          words.slice(0, start),
          words.slice(start + length),
        ];
        if (!after.concat(before.slice(1)).some((word) => FIELD.test(word)))
          return [];
        const same = `${before.join("_")} * ${after.join("_")}`;
        return [{ name, part, rest: [...before, ...after], same }];
      }),
    );
  });
  const members = Map.groupBy(ways, ({ same }) => same);
  const alike = new Map<string, Alike>();
  const best = new Map<string, { count: number; length: number }>();
  for (const { name, part, rest, same } of ways) {
    const count = members.get(same)?.length ?? 0;
    const { length } = part;
    const other = best.get(name);
    if (
      count < ALIKE ||
      (other &&
        (count < other.count ||
          (count === other.count && length >= other.length)))
    )
      continue;
    best.set(name, { count, length });
    alike.set(name, {
      part: part
        .map((word) => (word.length <= 3 ? word.toUpperCase() : spell([word])))
        .join(" "),
      rest: spell(rest),
    });
  }
  return alike;
}
