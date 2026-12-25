/** Where this app and its Metrics Book are, and what they share. All of it comes from the environment. */
export type Config = {
  /** Your Metrics Book, such as https://metrics.example.com. */
  stack: string;
  /** This app, as `origin` in its apps/<name>.yml has it. */
  origin: string;
  /**
   * What Metrics Book reads the feed with: the value of SOURCES__APP_STARTER__TOKEN
   * in your project. Without it the feed refuses every call.
   */
  feedToken?: string;
  /**
   * What Metrics Book signs its calls of an operation with: the value of
   * CONNECTION__APP_STARTER__SIGNING_KEY in your project. Without it every call
   * is refused.
   */
  signingKey?: string;
  /** The file that holds what the app keeps; in memory when a test leaves it out. */
  database?: string;
  /**
   * The supplier's API and the token it takes. Without both, no order can be
   * sent. `npm run dev` points them at the pretend supplier.
   */
  supplierUrl?: string;
  supplierToken?: string;
  /** How long the app waits for the supplier, when a test is in a hurry. */
  supplierTimeoutMs?: number;
  /**
   * Lets the guests of an open demo in, where a permission in apps/<name>.yml says
   * `guests: true` (guests.ts). Left out, only people get in.
   */
  guests?: boolean;
  /** The time, when a test says what it is. */
  now?: () => number;
  /** Where the public keys are, when a test serves its own. */
  keys?: string;
};

export function readConfig(environment: NodeJS.ProcessEnv): Config {
  const read = (name: string, example: string) => {
    const value = environment[name];
    if (value === undefined || value === "")
      throw new Error(`Set ${name}, such as ${name}=${example}`);
    return value;
  };
  const supplierUrl = environment.SUPPLIER_URL || undefined;
  // The token never travels in the clear, except on this machine.
  if (
    supplierUrl !== undefined &&
    !/^(https:\/\/|http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$))/u.test(
      supplierUrl,
    )
  )
    throw new Error("SUPPLIER_URL is an https address, or one on this machine");
  return {
    supplierUrl,
    supplierToken: environment.SUPPLIER_TOKEN || undefined,
    stack: read("METRICS_BOOK_URL", "https://metrics.example.com"),
    origin: read("APP_ORIGIN", "https://app-starter.example.com"),
    feedToken: environment.METRICS_BOOK_FEED_TOKEN,
    signingKey: environment.METRICS_BOOK_SIGNING_KEY,
    database: environment.DATABASE_FILE || "orders.db",
  };
}

/**
 * The settings of an open demo, where anybody at all may draft and send orders. It keeps
 * nothing after a restart, and has no supplier but the one demo.ts gives it.
 */
export function demoSettings(environment: NodeJS.ProcessEnv): Config {
  if (environment.SUPPLIER_URL !== undefined)
    throw new Error(
      "Take SUPPLIER_URL away: a demo that is open to everyone orders from the pretend supplier alone",
    );
  return {
    ...readConfig(environment),
    supplierToken: undefined,
    database: ":memory:",
    guests: true,
  };
}
