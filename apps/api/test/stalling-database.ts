import { connect, createServer, type AddressInfo } from "node:net";

/**
 * A way to a database that holds the answers back from the moment a statement with
 * `words` passes, as a server that stands still does: it did what it was asked, and
 * nobody hears of it. `answer` lets the held ones and all later ones through.
 */
export async function stallingDatabase(databaseUrl: string, words: string) {
  const target = new URL(databaseUrl);
  let stalled = false;
  let stalls = 0;
  const held: (() => void)[] = [];
  const server = createServer((client) => {
    const upstream = connect(Number(target.port || 5432), target.hostname);
    client.on("data", (sent: Buffer) => {
      if (stalls === 0 && sent.includes(words)) {
        stalls += 1;
        stalled = true;
      }
      upstream.write(sent);
    });
    upstream.on("data", (answer: Buffer) => {
      if (stalled) held.push(() => client.write(answer));
      else client.write(answer);
    });
    for (const [one, other] of [
      [client, upstream],
      [upstream, client],
    ] as const) {
      one.on("error", () => undefined);
      one.on("close", () => other.destroy());
    }
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = new URL(databaseUrl);
  url.hostname = "127.0.0.1";
  url.port = String((server.address() as AddressInfo).port);
  return {
    url: url.href,
    stalls: () => stalls,
    answer: () => {
      stalled = false;
      for (const send of held.splice(0)) send();
    },
    close: () => {
      server.close();
    },
  };
}
