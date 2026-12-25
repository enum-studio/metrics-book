import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { dateTimeFormat, DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { useContext, useEffect, useId, useRef, useState } from "react";
import { ApiError, api, type LeavingRow, read } from "../../../api/client";
import {
  useChangedHands,
  usePersonOnScreen,
} from "../../../api/account-reference";
import { pressId } from "../../../api/press-id";
import { ReadForAnother } from "../../../api/reader";
import { brandQuery } from "../../../shell/brand";
import { SideSheet } from "../../../shell/side-sheet";
import { Refused } from "../../../admin/ui";
import { sentence } from "../../../shell/text";
import type { Action, RecordEntry } from "./data";
import {
  ActionResult,
  ActionSendStatus,
  actionSendQuery,
  gaveUp,
  type ResultRow,
  sendState,
} from "../table/action-send";
import { ContinueDialog } from "../table/action-continue";
import { canContinue } from "../table/action-steps";
import { RecordList } from "./list";
import { ActionField, fieldValues, textOf } from "./action-field";
import { isLongText } from "./long-text";
import {
  figure,
  isOver,
  LimitLines,
  limitsQuery,
  tightest,
  under,
  windowWords,
} from "./action-limits";
import { inFormat, type Leaving, LeavingValues } from "./leaving-row";
import { calledBy, RowName } from "./row-name";
import { spelled } from "../../../reports/unseen";
import {
  askedAgain,
  asksForRow,
  rowStays,
  rowStaysWords,
} from "./leaving-words";
import { pickedLabels, type PickedLabels } from "./pick-list";
import { fieldRows, servicesOf } from "./said-rows";
import { refreshMenu } from "../../../api/stale-menu";
import { LiveSideContext } from "../live-side";
import type { SignedInPageViewer } from "../../viewer";

// Long enough that the press which asked to delete, held down or doubled, does
// not also confirm what nobody has read.
const READY_AFTER_MS = 500;

/** A lookup's answer, under the fields it was asked with. */
const ANSWER = "mt-6 border-t border-border pt-5";

const when = (at: string | number) =>
  dateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(at));

/** What one press sends, and what is kept of the form to say what was sent. */
type Sending = {
  data: FormData;
  /** What the picked values were called where they were picked. */
  labels?: PickedLabels;
  /** What a delete was refused with, and the api's words of what goes. */
  confirm?: { value: string; said: string } | undefined;
  /** That of the values of the row on the screen, where any leave. */
  digest?: string | undefined;
  /** One made for this ask, which the state does not hold yet. */
  press?: string;
};

export function ActionDrawer({
  action,
  entityKey,
  close,
  record,
  hide = false,
  viewer,
  onSent,
  appVersion,
  filled,
  filledFormats,
}: {
  action: Action;
  /** The row it starts on; null for an action that starts from nothing. */
  entityKey: string | null;
  close: () => void;
  record?: RecordEntry;
  hide?: boolean;
  viewer: SignedInPageViewer;
  /** A press was queued: whoever mounts this keeps asking after it once closed. */
  onSent?: (sendId: string) => void;
  /** The app's version in the menu the button was drawn from, for an app's operation. */
  appVersion?: string | undefined;
  /** What fields start with from a table's row; the person may change each. */
  filled?: Readonly<Record<string, string>>;
  /** The number formats of the columns filled from, by field, where one declares it. */
  filledFormats?: Readonly<Record<string, string>>;
}) {
  const brand =
    useQuery({
      ...brandQuery,
      enabled: Object.keys(filledFormats ?? {}).length > 0,
    }).data ?? DEFAULT_NUMBER_BRAND;
  const client = useQueryClient();
  const [confirmed, setConfirmed] = useState(false);
  // One press until a send is known to have done nothing: saving again after a
  // lost answer finds the first send and sends nothing more.
  const [press, setPress] = useState(pressId);
  /** The values the last lookup was asked with. */
  const askedWith = useRef<string>(undefined);
  // An action on a connection, a handler or an app sends; one on records writes here.
  const sends = !("records" in action.target);
  // A lookup changes nothing. Its answer stands under the fields, to ask again.
  const reads = sends && action.does === "read";
  /** New for each empty form, so nothing typed before is in it. */
  const [turn, setTurn] = useState(0);
  const app = "app" in action.target ? action.target : undefined;
  // The app may be paused, or taken from this person, while the panel is open.
  const { useAppPress, holdStopped } = useContext(LiveSideContext);
  const appNow = useAppPress([action])(action);
  const stopped =
    app === undefined
      ? undefined
      : appNow === null
        ? "You can no longer do this in the app"
        : "why" in appNow
          ? appNow.why
          : undefined;
  const label = hide
    ? "Hide record"
    : record === undefined
      ? action.label
      : "Edit record";
  // With no answer, or a server's error, a send may have happened all the same,
  // and a refusal of a later try does not say that it did not.
  const [lost, setLost] = useState(false);
  // The name and the values of the row the person sees, as they were first read or as a
  // refused press brought them, or why none may leave. Nothing else swaps them: a reading
  // in the background must not change what somebody is about to confirm.
  const [held, setHeld] = useState<
    { row: LeavingRow; before?: LeavingRow } | { refused: ApiError }
  >();
  const write = useMutation({
    // A refusal may carry values of the row, and they go with the panel.
    gcTime: 0,
    mutationFn: ({ data, confirm, digest, press: asked = press }: Sending) => {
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
                  ...(entityKey !== null && { entity_key: entityKey }),
                  fields,
                  ...(sends && { press_id: asked }),
                  ...(confirm !== undefined && { confirm: confirm.value }),
                  ...(digest !== undefined && { row_digest: digest }),
                  ...(appVersion !== undefined && { app_version: appVersion }),
                },
        }),
      );
    },
    onError: (error) => {
      if (error instanceof ApiError) {
        const row = error.detail?.row;
        if (asksForRow(error) && row !== undefined)
          setHeld((was) => ({
            row,
            ...(was !== undefined && "row" in was && { before: was.row }),
          }));
        else if (asksForRow(error) || rowStays(error))
          setHeld({ refused: error });
      }
      if (
        app !== undefined &&
        error instanceof ApiError &&
        error.kind === "actions.paused"
      ) {
        // Every button of the app in this tab stops until the menu is read again.
        holdStopped(client, app.app, "paused");
        void refreshMenu(client);
      }
      if (refusal(error))
        // What was refused may have been refused by figures that moved since.
        void client.invalidateQueries({
          queryKey: ["pages", "action_limits", action.name, entityKey],
        });
      else if (sends) setLost(true);
    },
    onSuccess: async (result) => {
      // Here, not in an effect: the panel may be closed before the answer.
      if (result.status === "pending" && result.send_id !== undefined)
        onSent?.(result.send_id);
      // The next lookup sends the row again, so it is asked about again.
      if (reads) setConfirmed(false);
      if (result.status === "done")
        await Promise.all([
          client.invalidateQueries({ queryKey: ["pages", "records"] }),
          client.invalidateQueries({ queryKey: ["pages", "custom-data"] }),
          client.invalidateQueries({ queryKey: ["live"] }),
        ]);
    },
  });
  const error = write.error;
  // With no answer, and no refusal, a save may have happened all the same.
  const unanswered = lost || (error !== null && !refusal(error));
  // The row holds something else than the person saw, or they saw none of it yet.
  const rowAsked = error instanceof ApiError && asksForRow(error);
  // A delete is refused until the person has read what goes and said yes. That yes
  // still stands when it is the row that changed.
  const unconfirmed =
    error instanceof ApiError &&
    error.kind === "actions.unconfirmed" &&
    typeof error.detail?.value === "string"
      ? { value: error.detail.value, said: error.message }
      : rowAsked
        ? write.variables?.confirm
        : undefined;
  // When that refusal came; the button waits a moment from then.
  const asked =
    unconfirmed === undefined && !rowAsked ? undefined : write.submittedAt;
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

  /** The send that goes on from the one before it, once the person continued. */
  const [continued, setContinued] = useState<string>();
  const [continuing, setContinuing] = useState(false);
  const sendId =
    write.data?.status === "pending"
      ? (continued ?? write.data.send_id)
      : undefined;
  const send = useQuery({
    ...actionSendQuery(sendId ?? "", usePersonOnScreen()),
    enabled: sendId !== undefined,
  });
  const state = !write.isSuccess
    ? undefined
    : sendId === undefined
      ? "done"
      : sendState(send.data, gaveUp(send.error));
  // Over, and known to be: what is left of a limit is worth reading again.
  const settled = state === "done" || state === "failed" || state === "part";
  // It goes on from where it stopped, and is never also started over from here. That
  // holds as well once it was continued, in this tab or in another.
  const goesOn =
    settled && send.data !== undefined && canContinue(send.data) && !reads;
  const wasContinued =
    continued !== undefined || send.data?.continued_by !== undefined;
  const follow = (next: string) => {
    setContinued(next);
    onSent?.(next);
  };

  const formId = useId();
  const overId = useId();
  const form = useRef<HTMLFormElement>(null);
  const numbers = hide
    ? []
    : action.fields.filter((field) => field.type === "number");
  const given = () =>
    Object.fromEntries(
      numbers.map(({ name }) => [
        name,
        textOf(record?.fields[name] ?? filled?.[name], true),
      ]),
    );
  const [typed, setTyped] = useState<Record<string, string>>(given);
  /** What stands in a filled field that is no number, once it was changed. */
  const [edited, setEdited] = useState<Record<string, string>>({});
  // Also with no number field: a used-up count shows before the press.
  const limits = useQuery({
    ...limitsQuery(
      action.name,
      entityKey,
      viewer,
      // Under a lookup's answer they are what the next one may take.
      reads && settled ? `after ${press}` : press,
    ),
    enabled: !hide,
  });
  if (held === undefined && limits.data?.row !== undefined) {
    setHeld({ row: limits.data.row });
    // A yes from before the row had its name on the screen was to its key.
    if (confirmed) setConfirmed(false);
  }
  const heldRow = held !== undefined && "row" in held ? held.row : undefined;
  // Also where the page was drawn before a deployment gave the action its columns.
  const sendsRow =
    (heldRow === undefined ? held !== undefined : heldRow.columns.length > 0) ||
    (action.from_row !== undefined &&
      entityKey !== null &&
      sends &&
      !hide &&
      record === undefined);
  const changedHands = useChangedHands(
    (sendsRow || heldRow !== undefined) && viewer.startsWith("person:")
      ? viewer
      : undefined,
  );
  const readByAnother = changedHands || limits.error instanceof ReadForAnother;
  const leavingNow = (): Leaving => {
    if (readByAnother)
      return { why: "Someone else is signed in now. Reload the page." };
    if (held !== undefined)
      return "row" in held ? held : rowStaysWords(held.refused);
    if (limits.isFetching) return { reading: true };
    if (limits.error instanceof ApiError && rowStays(limits.error))
      return rowStaysWords(limits.error);
    if (limits.error !== null)
      return {
        why: "What is sent from this row could not be read, so nothing can be sent.",
        advice: limits.error.message,
        again: () => void limits.refetch(),
      };
    return {
      why: "What is sent from this row was not shown, so nothing can be sent.",
      advice: "Reload the page, then try again.",
    };
  };
  // What limit lines may be drawn from. A lost press may already count in a fresh
  // figure, and after a reading that failed the old one is not to be trusted.
  const known = unanswered || limits.isError ? undefined : limits.data;
  // No value could pass: the api's own sentence stands alone, with nothing to fill in.
  const refused =
    known?.allowed === false
      ? known.text ||
        `You cannot do this${entityKey === null ? "" : " on this row"}.`
      : undefined;
  const leaving = sendsRow && refused === undefined ? leavingNow() : undefined;
  // Of the row as it stands on the screen: its values, or its name alone.
  const digest =
    leaving === undefined
      ? heldRow?.digest
      : "row" in leaving
        ? leaving.row.digest
        : undefined;
  // Nothing is sent of a row whose values are not on the screen.
  const unseen = leaving !== undefined && digest === undefined;
  // Nobody acts on a row they may not see, nor on one that was named to another.
  const barred =
    leaving !== undefined || hide
      ? undefined
      : readByAnother
        ? "Someone else is signed in now. Reload the page. Nothing is sent."
        : // A record that is there may be changed, whatever became of its row.
          record === undefined &&
            heldRow === undefined &&
            limits.error instanceof ApiError &&
            limits.error.kind === "action_not_found"
          ? "You may not see this row, or it is not in our data yet, so nothing can be sent."
          : undefined;
  const rowName = readByAnother ? undefined : heldRow?.name;
  // Where the row has a name, the title holds it alone and the key stands below, after
  // what its column calls it.
  const keyBelow =
    entityKey !== null && calledBy(rowName, entityKey) !== undefined
      ? entityKey
      : undefined;
  const values = useRef<HTMLElement>(null);
  // What is about to be confirmed, or why a press sent nothing, is in view, also
  // under many fields.
  const inView =
    leaving !== undefined &&
    (confirmed || rowAsked || (held !== undefined && "refused" in held));
  useEffect(() => {
    if (inView) values.current?.scrollIntoView({ block: "nearest" });
  }, [inView, digest]);
  const limitOf = (name: string) =>
    limits.data?.fields.find((each) => each.name === name);
  const unitOf = (name: string) => {
    const declared = action.fields.find((field) => field.name === name)?.unit;
    return (
      limitOf(name)?.unit ?? (typeof declared === "string" ? declared : null)
    );
  };
  const knownOf = (name: string) =>
    known?.fields.find((each) => each.name === name);
  // Said once: where the row could not be read, its own place says so.
  const limitsUnread = limits.isError && !unseen && barred === undefined;
  const figured = numbers.some(({ name }) => tightest(knownOf(name)));
  const over = numbers.filter(({ name }) =>
    isOver(knownOf(name), typed[name] ?? ""),
  );
  // The button says the figure only where there is no doubt which one it is.
  const [counted, ...others] = numbers.filter(
    (field) => field.unit !== undefined,
  );
  const amount =
    // Nothing is spent by a lookup, so its button names no figure.
    counted !== undefined && others.length === 0 && !reads
      ? typed[counted.name]
      : "";
  const unit = counted && unitOf(counted.name);
  const act =
    counted !== undefined && amount && unit !== null
      ? // The dot of the title: without it "order 900" reads as a number.
        `${label} · ${figure(Number(amount), unit)}`
      : label;

  const services = servicesOf(action);
  const deletes =
    action.does === "delete" ||
    limits.data?.deletes === true ||
    unconfirmed !== undefined;
  // Read again once it is over: what is left now is the api's to say.
  const after = useQuery({
    ...limitsQuery(action.name, entityKey, viewer, `after ${press}`),
    // Under a lookup the limits stand by its fields, read again for its next ask.
    enabled: !hide && !reads && settled,
  });

  const created =
    state === "done" && sendId !== undefined && action.does === "create";
  const typedRows = () => {
    if (hide || write.variables === undefined) return [];
    return fieldRows(
      fieldValues(action.fields, write.variables.data),
      action.fields,
      unitOf,
      undefined,
      write.variables.labels,
    );
  };
  const resultRows = (): ResultRow[] => {
    if (hide || write.variables === undefined) return [];
    // A send that finished happened then; any other when it was asked for.
    const finished =
      state === "done" || state === "part" ? send.data?.finished_at : null;
    const at: ResultRow = [
      "When",
      when(finished ?? send.data?.requested_at ?? write.submittedAt),
    ];
    // Held: a total counts a send until it surely did nothing.
    const held: ResultRow[] =
      send.data !== undefined &&
      ["pending", "sending", "waiting", "unknown"].includes(send.data.status)
        ? numbers.flatMap(({ name }): ResultRow[] => {
            const value = write.variables.data.get(name);
            const total = limitOf(name)?.left;
            return total && typeof value === "string" && value
              ? [
                  [
                    of(
                      total.per === "everyone"
                        ? "Held from everyone's limit"
                        : "Held from your limit",
                      name,
                    ),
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
                of(
                  each.left.per === "everyone"
                    ? "Left for everyone"
                    : "Left for you",
                  each.name,
                ),
                `${under(each.left)}${figure(each.left.value, each.unit)} in ${windowWords(each.left.within)}`,
              ],
            ]
          : [],
    );
    // A no says 0 also where no total counts presses, so only a yes is read.
    const times = after.data?.allowed ? after.data.presses_left : null;
    const whose = after.data?.presses_per === "everyone" ? "everyone" : "you";
    return [
      ...(created ? [] : typedRows()),
      at,
      ...held,
      ...left,
      ...(times === null
        ? []
        : [[`Times left for ${whose}`, String(times)] as const]),
    ];
  };
  /**
   * What a filled field started from and what stands in it now, where the two
   * differ. Numbers are compared as numbers and written whole: as the table writes
   * the column they came from, where its format rounds nothing of them.
   */
  const changeOf = (field: Action["fields"][number]) => {
    const { name, type } = field;
    const start = filled?.[name];
    if (start === undefined) return null;
    const number = type === "number";
    // A box of several lines holds each break as one, a line holds none.
    const held = isLongText(field)
      ? start.replace(/\r\n?/gu, "\n")
      : start.replace(/[\r\n]/gu, "");
    const now = (number ? typed[name] : edited[name]) ?? held;
    if (number ? now !== "" && Number(now) === Number(start) : now === held)
      return null;
    const format = filledFormats?.[name];
    const said = (text: string) =>
      text === ""
        ? "empty"
        : number
          ? format === undefined
            ? figure(Number(text), unitOf(name))
            : inFormat(text, format, brand)
          : type === "choice"
            ? sentence(text)
            : text;
    return `${said(held)} to ${said(now)}`;
  };
  const of = (term: string, name: string) =>
    numbers.length > 1 ? `${term} (${sentence(name).toLowerCase()})` : term;
  const changed = () => {
    setConfirmed(false);
    // Nothing was changed by a lookup whose answer was lost.
    if (reads && lost) setLost(false);
    // What was read before no longer is what would be deleted.
    if (unconfirmed !== undefined) write.reset();
  };
  const retry = () => {
    setContinued(undefined);
    setPress(pressId());
    setLost(false);
    setConfirmed(false);
    setHeld(undefined);
    write.reset();
  };
  /** An empty form for one more, as if the panel had just been opened. */
  const another = () => {
    retry();
    setTyped(given());
    setEdited({});
    setTurn(turn + 1);
  };
  const asking = write.isPending || (reads && state === "waiting");
  const footer =
    state === undefined || reads ? (
      <div className="flex w-full flex-col gap-3 px-1">
        <div className="flex max-h-[30dvh] flex-col gap-2 overflow-y-auto empty:hidden">
          {lost && (
            <p role="alert" className="text-worse">
              {reads
                ? "The answer was lost on the way. Ask again."
                : "It may have been sent. Save again here: it is sent only once. Do not reload or close this first."}
            </p>
          )}
          {unconfirmed !== undefined && <p role="alert">{unconfirmed.said}</p>}
          {rowAsked && held !== undefined && "row" in held ? (
            <p role="alert" className="font-semibold">
              {askedAgain(held.row, held.before, lost)}
            </p>
          ) : (lost && !refusal(error)) ||
            unconfirmed !== undefined ||
            // Said at the top, once the limits were read again.
            refused !== undefined ||
            // Said where the values stood.
            (held !== undefined && "refused" in held) ? null : (
            <Refused error={error} />
          )}
        </div>
        {stopped !== undefined && (
          <p role="status" className="font-semibold">
            {stopped}, so nothing is sent.
          </p>
        )}
        {barred !== undefined && (
          <p role="alert" className="font-semibold">
            {barred}
          </p>
        )}
        {!hide && refused === undefined && action.summary !== undefined && (
          <p className="text-ink-secondary">{action.summary}</p>
        )}
        {refused !== undefined ? (
          // Nothing may be sent, so there is no button for it: only the way out.
          <button
            key="close"
            type="button"
            className="mb-button h-11 w-full"
            onClick={(event) => {
              if (event.detail <= 1) close();
            }}
          >
            Close
          </button>
        ) : (
          <button
            key="act"
            form={formId}
            // Over a limit it looks quiet and still sends: the api says why not.
            className={`mb-button h-auto min-h-11 w-full py-2 whitespace-normal ${over.length > 0 ? "border-transparent bg-sunken text-ink-secondary" : deletes ? "destructive" : "primary"}`}
            type="submit"
            aria-describedby={
              over.length > 0 ? overId : unseen ? `${formId}-row` : undefined
            }
            disabled={
              asking ||
              unread ||
              stopped !== undefined ||
              barred !== undefined ||
              unseen
            }
            // A double click confirms nothing, and does not send again what
            // "Change and try again" has only just brought back.
            onClick={(event) => {
              if (event.detail > 1) event.preventDefault();
            }}
          >
            {asking
              ? reads
                ? "Asking"
                : "Saving"
              : unconfirmed !== undefined
                ? "Delete"
                : // The warnings of a lost answer say Save.
                  unanswered && !reads
                  ? hide
                    ? "Hide record"
                    : "Save"
                  : confirmed
                    ? `Confirm ${act}`
                    : hide
                      ? "Hide record"
                      : record !== undefined
                        ? "Save"
                        : act}
          </button>
        )}
      </div>
    ) : (
      <div key="result" className="flex w-full flex-wrap gap-2 px-1">
        {state === "done" && action.does === "create" && (
          <button
            type="button"
            className="mb-button h-11 flex-[1_1_10rem]"
            onClick={(event) => {
              if (event.detail <= 1) another();
            }}
          >
            Create another
          </button>
        )}
        {goesOn && (
          <button
            type="button"
            className="mb-button primary h-11 flex-[1_1_10rem]"
            aria-haspopup="dialog"
            onClick={(event) => {
              if (event.detail <= 1) setContinuing(true);
            }}
          >
            Continue
          </button>
        )}
        <button
          // One button from waiting to done, so it keeps the focus.
          type="button"
          className="mb-button h-11 flex-[1_1_10rem]"
          onClick={(event) => {
            // The second click of a double click would close an unseen result.
            if (event.detail > 1) return;
            if (state === "failed" && !goesOn && !wasContinued) retry();
            else close();
          }}
        >
          {state === "done"
            ? "Done"
            : state === "failed" && !goesOn && !wasContinued
              ? "Change and try again"
              : "Close"}
        </button>
      </div>
    );
  return (
    <SideSheet
      label={label}
      heading={
        // pl-1 and px-1 below: the sheet's head and foot pad 4px less than its
        // body, and the panel has one left edge.
        <div className="min-w-0 pl-1">
          <h2 className="text-heading font-semibold text-ink">
            {label}
            {entityKey !== null && (
              <>
                {" "}
                · <RowName name={rowName} entityKey={entityKey} alone />
              </>
            )}
          </h2>
          {(keyBelow !== undefined || services !== "") && (
            <p className="text-meta break-words text-ink-secondary">
              {keyBelow !== undefined && (
                <>
                  {rowName?.key_label ?? "Number"}{" "}
                  <bdi>{spelled(keyBelow)}</bdi>
                </>
              )}
              {keyBelow !== undefined && services !== "" && " · "}
              {services !== "" && `Goes to ${services}`}
            </p>
          )}
        </div>
      }
      opener={null}
      onClose={close}
      width={
        action.result?.some(({ type }) => type === "table") === true
          ? "sm:max-w-md lg:max-w-3xl"
          : "sm:max-w-md"
      }
      focusKey={
        state === undefined || reads ? `form ${String(turn)}` : "result"
      }
      footer={footer}
    >
      {refused !== undefined && (state === undefined || reads) && (
        <p
          role="status"
          className="mb-6 max-w-md font-semibold break-words last:mb-0"
        >
          {refused}
        </p>
      )}
      {"records" in action.target && entityKey !== null && (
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
        !reads &&
        (sendId === undefined ? (
          <ActionResult
            state="done"
            title={(!hide && action.done) || "Done"}
            said={[]}
            rows={resultRows()}
          />
        ) : (
          <ActionSendStatus
            key={sendId}
            sendId={sendId}
            confirms={"operation" in action.target}
            done={action.done}
            rows={resultRows()}
            typed={created ? typedRows() : undefined}
            openNext={follow}
            after={
              // Only where our own numbers hold such a row at all.
              action.does === "create" && action.entity !== undefined
                ? "The new row is in our numbers only after the next load."
                : undefined
            }
          />
        ))}
      {/* Kept while the result shows, so trying again starts from what was typed. */}
      <form
        key={turn}
        id={formId}
        ref={form}
        className={
          state === undefined || reads
            ? "flex max-w-md flex-col gap-5"
            : "hidden"
        }
        onChange={(event) => {
          // The control that changed, not the form the handler stands on.
          const box = event.target as EventTarget as HTMLInputElement;
          const { name, value } = box;
          if (filled?.[name] !== undefined)
            setEdited((all) => ({ ...all, [name]: value }));
          changed();
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" && event.repeat) event.preventDefault();
        }}
        onSubmit={(event) => {
          event.preventDefault();
          if (
            stopped !== undefined ||
            barred !== undefined ||
            refused !== undefined ||
            unseen
          )
            return;
          const data = new FormData(event.currentTarget);
          const labels = pickedLabels(event.currentTarget);
          if (reads) {
            if (asking) return;
            // It changes nothing there, and values of the row leave all the same.
            if (sendsRow && !confirmed && !unanswered) {
              setConfirmed(true);
              return;
            }
            // Each lookup is a press of its own. One that brought no answer is
            // asked after again, and only with the very same values: the fields
            // can change while it is asked, and the api takes a press once.
            const values = JSON.stringify(fieldValues(action.fields, data));
            const next =
              state === undefined && askedWith.current === values
                ? press
                : pressId();
            askedWith.current = values;
            setPress(next);
            setLost(false);
            write.mutate({ data, labels, press: next, digest });
            return;
          }
          if (state !== undefined) return;
          if (unconfirmed !== undefined)
            write.mutate({ data, labels, confirm: unconfirmed, digest });
          else if (
            (hide ||
              // What an app's operation does is the app's word, so it always asks.
              app !== undefined ||
              ((action.confirm === true || sendsRow) &&
                action.does !== "delete")) &&
            !confirmed &&
            // A lost press was confirmed, and saving it again is that press.
            !unanswered
          )
            setConfirmed(true);
          else write.mutate({ data, labels, digest });
        }}
      >
        {hide && (
          <p>
            Hide this record from the current list? Its history will remain
            available.
          </p>
        )}
        {/* Out of sight and not gone where nothing may be sent: a limit read again
            may let what was typed through after all. */}
        <div className={refused === undefined ? "contents" : "hidden"}>
          {!hide &&
            action.fields.map((field) => {
              const { name } = field;
              const limit = field.type === "number" ? knownOf(name) : undefined;
              const lines = `${formId}-${name}`;
              const first = name === numbers[0]?.name;
              const alone = first && !figured;
              // Whether anything stands under the field to describe it.
              const noted =
                !unanswered &&
                // Where nothing may be sent, the api's sentence stands alone.
                refused === undefined &&
                (limitsUnread ||
                  tightest(limit) !== undefined ||
                  (alone && known?.more_rules === true));
              const input = (
                <ActionField
                  key={name}
                  field={field}
                  entityKey={entityKey}
                  current={record?.fields[name] ?? filled?.[name]}
                  error={error}
                  markOptional
                  number={
                    field.type !== "number"
                      ? undefined
                      : {
                          alone: action.fields.length === 1,
                          unit: unitOf(name),
                          over: over.some((each) => each.name === name),
                          // Kept while the lines are not drawn: the browser must
                          // not start to block what it has let through.
                          capped: tightest(limitOf(name)) !== undefined,
                          describedBy: noted ? lines : undefined,
                          onText: (value) => {
                            setTyped((all) => ({ ...all, [name]: value }));
                          },
                          below: !noted ? null : limitsUnread ? (
                            <p
                              id={lines}
                              className="text-meta text-ink-secondary"
                            >
                              Your limits could not be read.
                            </p>
                          ) : (
                            known && (
                              <LimitLines
                                id={lines}
                                overId={
                                  over[0]?.name === name
                                    ? overId
                                    : `${lines}-over`
                                }
                                limit={limit}
                                answer={known}
                                typed={typed[name] ?? ""}
                                min={field.min}
                                alone={alone}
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
                                  changed();
                                }}
                              />
                            )
                          ),
                        }
                  }
                />
              );
              if (filled?.[name] === undefined) return input;
              const change = changeOf(field);
              // One wrapper, changed or not: another would draw a new input.
              return (
                <div key={name} className="flex flex-col gap-1">
                  {input}
                  {change !== null && (
                    <p className="text-meta break-words text-ink-secondary">
                      {change}
                    </p>
                  )}
                </div>
              );
            })}
        </div>
        {leaving !== undefined && (
          <LeavingValues
            id={`${formId}-row`}
            leaving={leaving}
            place={values}
          />
        )}
      </form>
      {continuing && sendId !== undefined && (
        <ContinueDialog
          sendId={sendId}
          label={label}
          about={
            entityKey === null ? null : { key: entityKey, name: rowName?.text }
          }
          close={() => {
            setContinuing(false);
          }}
          onSent={(next) => {
            setContinuing(false);
            follow(next);
          }}
        />
      )}
      {reads && write.isPending && (
        <div className={ANSWER}>
          <ActionResult state="waiting" title="Asking" said={[]} />
        </div>
      )}
      {reads && sendId !== undefined && (
        <div className={ANSWER}>
          <ActionSendStatus
            key={sendId}
            sendId={sendId}
            done={action.done}
            asked={[
              ...typedRows()
                .filter(([, value]) => !onLines(value))
                .map(([name, value]) => `${name}: ${value}`),
              when(write.submittedAt),
            ].join(" · ")}
            rows={typedRows().filter(([, value]) => onLines(value))}
          />
        </div>
      )}
    </SideSheet>
  );
}

/**
 * Several choices, or a text of several lines. Each keeps its own line, so that a choice
 * with a comma in it never reads as two.
 */
const onLines = (value: string) => value.includes("\n");

/** An answer that says nothing was done. */
function refusal(error: unknown) {
  return error instanceof ApiError && error.status >= 400 && error.status < 500;
}
