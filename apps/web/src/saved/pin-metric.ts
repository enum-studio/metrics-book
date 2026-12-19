import { KEY_NUMBERS_MAX } from "@metrics-book/charts/page-queries";
import {
  type QueryClient,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { treeQuery } from "../api/catalog";
import { api, ApiError, read } from "../api/client";
import { ownHomeQuery } from "../api/curation";
import { standardLead } from "../home/lead";
import { railPreference } from "../pages/rail";
import { shellQuery } from "../pages/data";
import { meQuery } from "../shell/theme";
import { personViewer } from "../pages/viewer";
import { PIN_LIMIT, pinLimitReached, pinsQuery, refusalText } from "./queries";

const missing = (error: unknown) =>
  error instanceof ApiError && error.status === 404;

/** Pins one metric at the end; false when it was pinned already. */
const add = async (target: string) =>
  (
    await read(
      api.POST("/api/v1/me/pins", { body: { kind: "metric", target } }),
    )
  ).changed;

/** Unpins these in turn. One that is gone already counts as done, so a failed run can be repeated. */
async function drop(targets: readonly string[]) {
  for (const target of targets)
    try {
      await read(
        api.DELETE("/api/v1/me/pins", {
          params: { query: { kind: "metric", target } },
        }),
      );
    } catch (error) {
      if (!missing(error)) throw error;
    }
}

/**
 * Pins these in turn, all or none: a failure takes back what this run added,
 * the one it failed on included, since its answer may be what was lost.
 * `optional` ones the api no longer knows are skipped. Answers which of them
 * this run added and which are pinned now.
 */
async function addAll(
  targets: readonly string[],
  optional: readonly string[] = [],
) {
  const added: string[] = [];
  const pinned: string[] = [];
  for (const target of targets)
    try {
      if (await add(target)) added.push(target);
      pinned.push(target);
    } catch (error) {
      if (missing(error) && optional.includes(target)) continue;
      try {
        await drop([...added, target]);
      } catch {
        throw new ApiError(
          error instanceof ApiError ? error.status : 0,
          "pins.partly_added",
          `${refusalText(error, "The metric could not be pinned.")} Some of your project's numbers stayed pinned to your home.`,
        );
      }
      throw error;
    }
  return { added, pinned };
}

/** The key numbers the home shows with nothing pinned, as pins name them. */
async function standardNumbers(client: QueryClient): Promise<string[]> {
  const [tree, shell, me, home] = await Promise.all([
    client.query(treeQuery),
    client.query(shellQuery),
    client.query(meQuery),
    client.query(ownHomeQuery),
  ]);
  const sections = home.fallback ? [] : home.sections;
  // The team the Team switcher shows; one that is gone counts as none picked.
  const saved = railPreference(`team:${personViewer(me.id)}`);
  const picked =
    sections.some((team) => team.role === saved) ||
    shell.groups.some((group) => group.teams?.includes(saved))
      ? saved
      : "";
  return standardLead(
    tree.domains.flatMap((domain) => domain.metrics),
    shell,
    sections,
    picked,
  ).leads.map((metric) => `${metric.dataset}.${metric.name}`);
}

/** The person's pins now, and the metrics among them they may open, in order. */
async function pinsNow(client: QueryClient) {
  const { items } = await client.query({ ...pinsQuery, staleTime: 0 });
  const metrics = items
    .filter((pin) => pin.kind === "metric")
    .toSorted((a, b) => a.position - b.position);
  return {
    count: items.length,
    held: metrics.map((pin) => pin.target),
    open: metrics.filter((pin) => pin.state === "ok").map((pin) => pin.target),
  };
}

const same = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((each, index) => each === b[index]);

/**
 * Pins and unpins a metric from its own page. Pinned metrics take the place
 * of the project's key numbers, so a person's first one brings those along,
 * the same start as Customize. Unpinning one that leaves exactly the
 * project's numbers lets those go too, so the home follows the project again.
 * Each answers the metrics it changed, in order, which `restore` and `remove`
 * take to undo it. They run one after another, whichever page asked.
 */
export function usePinMetric() {
  const client = useQueryClient();
  const common = {
    scope: { id: "metric-pins" },
    onSettled: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: ["saved"] }),
        client.invalidateQueries({ queryKey: ["pins"] }),
      ]),
  };
  const pin = useMutation({
    ...common,
    mutationFn: async (target: string) => {
      const { count, held, open } = await pinsNow(client);
      // Without the project's numbers the pin would hide them, so a failed
      // read of them refuses it.
      const standard = open.length === 0 ? await standardNumbers(client) : [];
      const adding = [...new Set([...standard, target])].filter(
        (each) => !held.includes(each),
      );
      if (count + adding.length > PIN_LIMIT) throw pinLimitReached();
      const { added, pinned } = await addAll(
        adding,
        standard.filter((each) => each !== target),
      );
      return {
        added,
        /** Whether the home draws its number, or its name only. */
        drawn: [...open, ...pinned].indexOf(target) < KEY_NUMBERS_MAX,
      };
    },
  });
  const unpin = useMutation({
    ...common,
    mutationFn: async (target: string) => {
      const { open } = await pinsNow(client);
      const rest = open.filter((each) => each !== target);
      // Unpinning works without the project's numbers; only the tidying waits.
      const standard =
        rest.length === 0
          ? []
          : await standardNumbers(client).catch(() => undefined);
      await drop([target]);
      if (standard === undefined || rest.length === 0 || !same(rest, standard))
        return [target];
      await drop(rest);
      return open;
    },
  });
  const restore = useMutation({
    ...common,
    mutationFn: (targets: readonly string[]) => addAll(targets),
  });
  const remove = useMutation({ ...common, mutationFn: drop });
  return { pin, unpin, restore, remove };
}
