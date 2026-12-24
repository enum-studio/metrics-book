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
  return {
    stack: read("METRICS_BOOK_URL", "https://metrics.example.com"),
    origin: read("APP_ORIGIN", "https://app-starter.example.com"),
    feedToken: environment.METRICS_BOOK_FEED_TOKEN,
    signingKey: environment.METRICS_BOOK_SIGNING_KEY,
    database: environment.DATABASE_FILE || "orders.db",
  };
}
