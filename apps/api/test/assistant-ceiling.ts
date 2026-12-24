/** A rule under the shipped one of access/policies/assistant.yaml, as a project writes it. */
export const withheld = (expression: string, action = "look") => `
    - actions: [${action}]
      effect: EFFECT_DENY
      roles: ["*"]
      condition:
        match:
          expr: '${expression}'
`;

/** Nobody's assistant sees what carries this tag. */
export const tagWithheld = (tag: string) =>
  withheld(`R.attr.kind == "policy_tag" && R.attr.name == "${tag}"`);

/** One question as it reached Cerbos. */
export type Sent = { kind: string; id: string; action: string };

/** The questions about a thing that went out without the one about `assistant` beside them. */
export function unaccompanied(sent: readonly Sent[]): Sent[] {
  const ceilings = new Set(
    sent
      .filter(({ kind }) => kind === "assistant")
      // A question put because of an action ends with the action's name.
      .map(({ id }) => id.replace(/:for:[^:]*$/u, "")),
  );
  return sent.filter(
    ({ kind, id, action }) =>
      kind !== "assistant" && !ceilings.has(`${kind}:${id}:${action}`),
  );
}

/**
 * Sends one request for every method and path the app registered under /api/v1, for each
 * name a parameter may stand for and each body. Gives the routes that `send` says
 * reached Cerbos. The routes are the app's own list, so a new one is walked unasked.
 */
export async function walkRoutes({
  routes,
  names,
  bodies,
  send,
}: {
  routes: readonly { method: string; path: string }[];
  names: readonly string[];
  bodies: readonly unknown[];
  send: (path: string, init: RequestInit) => Promise<boolean>;
}): Promise<string[]> {
  const reached = new Set<string>();
  const registered = new Map(
    routes
      .filter(({ path }) => path.startsWith("/api/v1/") && !path.endsWith("*"))
      .map((route) => [`${route.method} ${route.path}`, route]),
  );
  for (const [name, { method, path }] of registered) {
    const parameter = /:\w+(?:\{(?:[^{}]|\{[^{}]*\})*\})?/g;
    const paths = parameter.test(path)
      ? names.map((each) => path.replace(parameter, each))
      : [path];
    const reads = method === "GET" || method === "HEAD" || method === "ALL";
    for (const each of paths)
      for (const body of reads ? [undefined] : bodies)
        if (
          await send(each, {
            method: method === "ALL" ? "GET" : method,
            ...(body !== undefined && { body: JSON.stringify(body) }),
          })
        )
          reached.add(name);
  }
  return [...reached];
}
