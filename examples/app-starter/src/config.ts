/** Where this app and its Metrics Book are. Both come from the environment. */
export type Config = {
  /** Your Metrics Book, such as https://metrics.example.com. */
  stack: string;
  /** This app, as `origin` in its apps/<name>.yml has it. */
  origin: string;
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
  };
}
