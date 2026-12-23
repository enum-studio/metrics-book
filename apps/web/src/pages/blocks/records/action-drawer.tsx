import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { dateTimeFormat } from "@metrics-book/charts";
import { useEffect, useId, useRef, useState } from "react";
import { ApiError, api, read } from "../../../api/client";
import { pressId } from "../../../api/press-id";
import { SideSheet } from "../../../shell/side-sheet";
import { Refused } from "../../../admin/ui";
import { sentence } from "../../../shell/text";
import type { Action, RecordEntry } from "./data";
import {
  ActionResult,
  ActionSendStatus,
  actionSendQuery,
  type ResultRow,
  sendState,
} from "../table/action-send";
import { RecordList } from "./list";
import { ActionField, fieldValues, textOf } from "./action-field";
import {
  figure,
  isOver,
  LimitLines,
  limitsQuery,
  tightest,
  windowWords,
} from "./action-limits";

import type { SignedInPageViewer } from "../../viewer";

// Long enough that the press which asked to delete, held down or doubled, does
// not also confirm what nobody has read.
const READY_AFTER_MS = 500;

export function ActionDrawer({
  action,
  entityKey,
  close,
  record,
  hide = false,
  viewer,
}: {
  action: Action;
  entityKey: string;
  close: () => void;
  record?: RecordEntry;
  hide?: boolean;
  viewer: SignedInPageViewer;
}) {
  const client = useQueryClient();
  const [confirmed, setConfirmed] = useState(false);
  // One press until a send is known to have done nothing: saving again after a
  // lost answer finds the first send and sends nothing more.
  const [press, setPress] = useState(pressId);
  // An action on a connection or a handler sends; one on records writes here.
  const sends = !("records" in action.target);
  const label = hide
    ? "Hide record"
    : record === undefined
      ? action.label
      : "Edit record";
  // With no answer, or a server's error, a send may have happened all the same,
  // and a refusal of a later try does not say that it did not.
  const [lost, setLost] = useState(false);
  const write = useMutation({
    mutationFn: ({ data, confirm }: { data: FormData; confirm?: string }) => {
      if (hide && record !== undefined)
        return read(
          api.POST("/api/v1/actions/{name}", {
            params: { path: { name: action.name } },
            body: { record_id: record.id, hide: true },
          }),
        );
      const fields = fieldValues(action.fields, data);
      return read(
        api.POST("/api/v1/actions/{name}", {
          params: { path: { name: action.name } },
          body:
            record !== undefined
              ? { record_id: record.id, fields }
              : {
                  entity_key: entityKey,
                  fields,
                  ...(sends && { press_id: press }),
                  ...(confirm !== undefined && { confirm }),
                },
        }),
      );
    },
    onError: (error) => {
      if (sends && !refusal(error)) setLost(true);
    },
    onSuccess: async (result) => {
      if (result.status === "done")
        await Promise.all([
          client.invalidateQueries({ queryKey: ["pages", "records"] }),
          client.invalidateQueries({ queryKey: ["pages", "custom-data"] }),
        ]);
    },
  });
  const error = write.error;
  // A delete is refused until the person has read what goes and said yes.
  const unconfirmed =
    error instanceof ApiError &&
    error.kind === "actions.unconfirmed" &&
    typeof error.detail?.value === "string"
      ? error.detail.value
      : undefined;
  // When that refusal came; the button waits a moment from then.
  const asked = unconfirmed === undefined ? undefined : write.submittedAt;
  const [seen, setSeen] = useState<number>();
  useEffect(() => {
    if (asked === undefined) return;
    const timer = setTimeout(() => {
      setSeen(asked);
    }, READY_AFTER_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [asked]);
  const unread = asked !== undefined && seen !== asked;

  const formId = useId();
  const overId = useId();
  const form = useRef<HTMLFormElement>(null);
  const numbers = hide
    ? []
    : action.fields.filter((field) => field.type === "number");
  const [typed, setTyped] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      numbers.map(({ name }) => [name, textOf(record?.fields[name], true)]),
    ),
  );
  const limits = useQuery({
    ...limitsQuery(action.name, entityKey, viewer, press),
    enabled: numbers.length > 0,
  });
  const limitOf = (name: string) =>
    limits.data?.fields.find((each) => each.name === name);
  const unitOf = (name: string) => {
    const declared = action.fields.find((field) => field.name === name)?.unit;
    return (
      limitOf(name)?.unit ?? (typeof declared === "string" ? declared : null)
    );
  };
  const over = numbers.filter(({ name }) =>
    isOver(limitOf(name), typed[name] ?? ""),
  );
  // The button says the figure only where there is no doubt which one it is.
  const [counted, ...others] = numbers.filter(
    (field) => field.unit !== undefined,
  );
  const amount =
    counted !== undefined && others.length === 0 ? typed[counted.name] : "";
  const unit = counted && unitOf(counted.name);
  const act =
    counted !== undefined && amount && unit !== null
      ? `${label} ${figure(Number(amount), unit)}`
      : label;

  const sendId =
    write.data?.status === "pending" ? write.data.send_id : undefined;
  const send = useQuery({
    ...actionSendQuery(sendId ?? ""),
    enabled: sendId !== undefined,
  });
  const state = !write.isSuccess
    ? undefined
    : sendId === undefined
      ? "done"
      : sendState(send.data?.status, send.error !== null);
  // Read again once it is over: what is left now is the api's to say.
  const after = useQuery({
    ...limitsQuery(action.name, entityKey, viewer, `after ${press}`),
    enabled: numbers.length > 0 && (state === "done" || state === "failed"),
  });
  // With no answer, and no refusal, a save may have happened all the same.
  const unanswered = lost || (error !== null && !refusal(error));

  const resultRows = (): ResultRow[] => {
    if (hide || write.variables === undefined) return [];
    const sent: ResultRow[] = Object.entries(
      fieldValues(action.fields, write.variables.data),
    ).map(([name, value]) => [
      sentence(name),
      typeof value === "number"
        ? figure(value, unitOf(name))
        : typeof value === "boolean"
          ? value
            ? "Yes"
            : "No"
          : action.fields.find((field) => field.name === name)?.type ===
              "choice"
            ? sentence(value)
            : value,
    ]);
    const at = send.data?.requested_at ?? write.submittedAt;
    const when: ResultRow = [
      state === "waiting"
        ? "Asked"
        : state === "done"
          ? sends
            ? "Sent"
            : "Saved"
          : "Tried",
      dateTimeFormat("en-GB", {
        day: "numeric",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
      }).format(new Date(at)),
    ];
    // Held: a total counts a send until it surely did nothing.
    const held: ResultRow[] =
      send.data !== undefined &&
      ["pending", "sending", "unknown"].includes(send.data.status)
        ? numbers.flatMap(({ name }): ResultRow[] => {
            const value = write.variables.data.get(name);
            return limitOf(name)?.left && typeof value === "string" && value
              ? [
                  [
                    of("Held from your limit", name),
                    figure(Number(value), unitOf(name)),
                  ],
                ]
              : [];
          })
        : [];
    const left: ResultRow[] = (after.data?.fields ?? []).flatMap(
      (each): ResultRow[] =>
        each.left
          ? [
              [
                of("Left for you", each.name),
                `${figure(each.left.value, each.unit)} in ${windowWords(each.left.within)}`,
              ],
            ]
          : [],
    );
    const times = after.data?.presses_left;
    return [
      ...sent,
      when,
      ...held,
      ...left,
      ...(times === null || times === undefined
        ? []
        : [["Times left for you", String(times)] as const]),
    ];
  };
  const of = (term: string, name: string) =>
    numbers.length > 1 ? `${term} (${sentence(name).toLowerCase()})` : term;
  const retry = () => {
    setPress(pressId());
    setLost(false);
    setConfirmed(false);
    write.reset();
  };
  const footer =
    state === undefined ? (
      <div className="flex w-full flex-col gap-3">
        <div className="flex max-h-[30dvh] flex-col gap-2 overflow-y-auto empty:hidden">
          {lost && (
            <p role="alert" className="text-worse">
              It may have been sent. Save again here: it is sent only once. Do
              not reload or close this first.
            </p>
          )}
          {lost && !refusal(error) ? null : unconfirmed === undefined ? (
            <Refused error={error} />
          ) : (
            <p role="alert">{error?.message}</p>
          )}
        </div>
        {!hide && action.summary !== undefined && (
          <p className="text-ink-secondary">{action.summary}</p>
        )}
        <button
          key="act"
          form={formId}
          // Over a limit it looks quiet and still sends: the api says why not.
          className={`mb-button h-11 w-full ${over.length > 0 ? "border-transparent bg-sunken text-ink-secondary" : "primary"}`}
          type="submit"
          aria-describedby={over.length > 0 ? overId : undefined}
          disabled={write.isPending || unread}
          onClick={(event) => {
            if (asked !== undefined && event.detail > 1) event.preventDefault();
          }}
        >
          {write.isPending
            ? "Saving"
            : unconfirmed !== undefined
              ? "Delete"
              : confirmed
                ? `Confirm ${act}`
                : hide
                  ? "Hide record"
                  : // The warnings of a lost answer say Save.
                    unanswered || record !== undefined
                    ? "Save"
                    : act}
        </button>
      </div>
    ) : (
      <button
        key={state}
        type="button"
        className="mb-button h-11 w-full"
        onClick={state === "failed" ? retry : close}
      >
        {state === "done"
          ? "Done"
          : state === "failed"
            ? "Change and try again"
            : "Close"}
      </button>
    );
  return (
    <SideSheet
      label={label}
      heading={
        <h2 className="text-heading font-semibold text-ink">
          {label} · <span className="break-all">{entityKey}</span>
        </h2>
      }
      opener={null}
      onClose={close}
      width="sm:max-w-md"
      focusKey={state === undefined ? "form" : "result"}
      footer={footer}
    >
      {"records" in action.target && (
        <section aria-label="Record history" className="mb-6">
          <h3 className="text-section mb-3">Record history</h3>
          <RecordList
            viewer={viewer}
            type={action.target.records}
            entityKey={entityKey}
            history
            expanded
          />
        </section>
      )}
      {state !== undefined &&
        (sendId === undefined ? (
          <ActionResult
            state="done"
            title="Done"
            said={[]}
            rows={resultRows()}
          />
        ) : (
          <ActionSendStatus
            sendId={sendId}
            confirms={"operation" in action.target}
            rows={resultRows()}
          />
        ))}
      {/* Kept while the result shows, so trying again starts from what was typed. */}
      <form
        id={formId}
        ref={form}
        className={state === undefined ? "flex flex-col gap-5" : "hidden"}
        onChange={() => {
          setConfirmed(false);
          // What was read before no longer is what would be deleted.
          if (unconfirmed !== undefined) write.reset();
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" && event.repeat) event.preventDefault();
        }}
        onSubmit={(event) => {
          event.preventDefault();
          if (state !== undefined) return;
          const data = new FormData(event.currentTarget);
          if (unconfirmed !== undefined)
            write.mutate({ data, confirm: unconfirmed });
          else if (
            (hide || (action.confirm === true && action.does !== "delete")) &&
            !confirmed
          )
            setConfirmed(true);
          else write.mutate({ data });
        }}
      >
        {hide && (
          <p>
            Hide this record from the current list? Its history will remain
            available.
          </p>
        )}
        {!hide &&
          action.fields.map((field) => {
            const { name } = field;
            const limit = limitOf(name);
            const text = typed[name] ?? "";
            const lines = `${formId}-${name}`;
            const drawn = tightest(limit) !== undefined;
            return (
              <ActionField
                key={name}
                field={field}
                current={record?.fields[name]}
                error={error}
                markOptional
                number={
                  field.type !== "number"
                    ? undefined
                    : {
                        unit: unitOf(name),
                        over: isOver(limit, text),
                        capped: drawn,
                        describedBy: drawn ? lines : undefined,
                        onText: (value) => {
                          setTyped((all) => ({ ...all, [name]: value }));
                        },
                        below: limits.isError ? (
                          <p className="text-meta text-ink-secondary">
                            Your limits could not be read.
                          </p>
                        ) : (
                          limits.data && (
                            <LimitLines
                              id={lines}
                              overId={
                                over[0]?.name === name
                                  ? overId
                                  : `${lines}-over`
                              }
                              limit={limit}
                              answer={limits.data}
                              typed={text}
                              min={field.min}
                              use={(value) => {
                                const input =
                                  form.current?.elements.namedItem(name);
                                if (input instanceof HTMLInputElement) {
                                  input.value = String(value);
                                  // The button that was pressed goes away.
                                  input.focus();
                                }
                                setTyped((all) => ({
                                  ...all,
                                  [name]: String(value),
                                }));
                                setConfirmed(false);
                              }}
                            />
                          )
                        ),
                      }
                }
              />
            );
          })}
      </form>
    </SideSheet>
  );
}

/** An answer that says nothing was done. */
function refusal(error: unknown) {
  return error instanceof ApiError && error.status >= 400 && error.status < 500;
}
