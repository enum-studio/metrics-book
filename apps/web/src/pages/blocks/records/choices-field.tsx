/**
 * A choice from a read action's answer. The form runs the read when it opens, as
 * any lookup is run, so its roles, limits, pauses and audit are the read's own.
 * The person's answer of the last 10 minutes for the same row is used again. The
 * api holds the press to the answer it kept, never to this list.
 */
import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { api, ApiError, read } from "../../../api/client";
import { usePersonOnScreen } from "../../../api/account-reference";
import { pressId } from "../../../api/press-id";
import { sendFor } from "../table/action-send";
import { underWay } from "../table/action-steps";
import type { Action } from "./data";
import { PickList, type Pick } from "./pick-list";

type Field = Action["fields"][number];
type From = NonNullable<Field["options_from"]>;

const KEPT_MS = 10 * 60_000;
/** How often the send is asked after, and for how long. */
const ASK_MS = 1000;
const ASKS = 60;

const textOf = (cell: unknown) =>
  typeof cell === "string"
    ? cell
    : typeof cell === "number" || typeof cell === "boolean"
      ? String(cell)
      : "";

/** Value and label of each row, each value once; none where the value is masked. */
export function picksIn(
  { table, value, label }: From,
  result: Record<string, unknown> | undefined,
  masked: readonly { result: string; column: string }[] = [],
): Pick[] {
  const rows = result?.[table];
  if (
    !Array.isArray(rows) ||
    masked.some((each) => each.result === table && each.column === value)
  )
    return [];
  const found = new Map<string, string>();
  for (const row of rows as Record<string, unknown>[]) {
    const key = textOf(row[value]);
    if (key !== "" && key.length <= 200 && !found.has(key))
      // A service's text: no control character is drawn.
      found.set(key, textOf(row[label]).replaceAll(/\p{Cc}/gu, "") || key);
  }
  return [...found]
    .slice(0, 1000)
    .map(([key, said]) => ({ value: key, label: said }));
}

async function fetchChoices(
  from: From,
  entityKey: string | null,
  person: string | undefined,
  signal: AbortSignal,
) {
  const asked = await read(
    api.POST("/api/v1/actions/{name}", {
      params: { path: { name: from.action } },
      body: {
        ...(from.row && entityKey !== null && { entity_key: entityKey }),
        fields: {},
        press_id: pressId(),
      },
      signal,
    }),
  );
  const id = asked.status === "pending" ? asked.send_id : undefined;
  if (id === undefined) throw new Error("The read was not sent.");
  for (let ask = 0; ask < ASKS; ask += 1) {
    signal.throwIfAborted();
    const send = await sendFor(id, person);
    if (send.status === "done" && send.result !== undefined)
      return picksIn(from, send.result, send.masked);
    if (send.status !== "done" && !underWay(send))
      throw new Error(send.advice || "The choices could not be read.");
    await new Promise((resolve) => setTimeout(resolve, ASK_MS));
  }
  throw new Error("The choices are taking too long. Try again.");
}

export function ChoicesField({
  field,
  from,
  entityKey,
  legend,
  children,
}: {
  field: Field;
  from: From;
  entityKey: string | null;
  legend: ReactNode;
  children?: ReactNode;
}) {
  const person = usePersonOnScreen();
  const choices = useQuery({
    queryKey: ["pages", "choices", from.action, entityKey, person ?? null],
    queryFn: ({ signal }) => fetchChoices(from, entityKey, person, signal),
    staleTime: KEPT_MS,
    gcTime: KEPT_MS,
    // A read is a send: it is asked anew only by the person.
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    meta: { keep: () => false },
  });
  const again = (words: string) => (
    <button
      type="button"
      className="mb-button min-h-11 self-start px-4"
      disabled={choices.isFetching}
      onClick={() => void choices.refetch()}
    >
      {words}
    </button>
  );
  return (
    <PickList
      name={field.name}
      legend={legend}
      required={field.required}
      multiple={
        field.type === "list"
          ? { min: field.min ?? 0, max: field.max }
          : undefined
      }
      picks={choices.data ?? []}
      status={
        choices.isFetching ? (
          <p role="status" className="text-ink-secondary">
            Getting the choices
          </p>
        ) : choices.error !== null ? (
          <div role="alert" className="flex flex-col gap-2">
            <p className="text-worse">
              {choices.error instanceof ApiError
                ? `${choices.error.message} ${choices.error.detail?.suggestion ?? ""}`
                : choices.error.message}
            </p>
            {again("Try again")}
          </div>
        ) : choices.data?.length === 0 ? (
          <p role="status" className="text-ink-secondary">
            No choices to pick from.
          </p>
        ) : null
      }
    >
      {/* Nothing to read again until a first answer is there. */}
      {choices.data !== undefined && choices.error === null && again("Refresh")}
      {children}
    </PickList>
  );
}
