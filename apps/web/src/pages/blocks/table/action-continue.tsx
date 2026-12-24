/*
 * Continue: a person goes on with a send that stopped where its handler can go on
 * (D6 of docs/specs/2026-12-23-apps-and-their-contracts.md). The api says that it can,
 * until when, and in a dry run what goes: this shows it and carries the yes.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import {
  useChangedHands,
  usePersonOnScreen,
} from "../../../api/account-reference";
import { ApiError, api, type LeavingRow, read } from "../../../api/client";
import { pressId } from "../../../api/press-id";
import { ANSWERED_FOR_HEADER, readFor } from "../../../api/reader";
import { SideSheet } from "../../../shell/side-sheet";
import { Loading } from "../../../shell/states";
import type { Action } from "../records/data";
import { LeavingValues, Said } from "../records/leaving-row";
import {
  askedAgain,
  asksForRow,
  changedSince,
  rowStays,
  rowStaysWords,
} from "../records/leaving-words";
import { RowName } from "../records/row-name";
import { fieldRows } from "../records/said-rows";
import { ResultRows } from "./action-send";
import { canContinue, type Chain, doneAlready } from "./action-steps";

/** The row a send is about, as the screen that offers Continue has it. */
export type About = {
  key: string;
  name?: string | null | undefined;
} | null;

// Long enough that the second click of a double click confirms nothing unread.
const READY_AFTER_MS = 500;

/** The row as the first send gave it, for those columns that hold something else now. */
const beforeOf = (
  row: LeavingRow,
  changed: readonly { name: string; was: string | boolean | null }[],
): LeavingRow => ({
  ...row,
  columns: row.columns.map((column) => {
    const was = changed.find(({ name }) => name === column.name);
    return was === undefined ? column : { ...column, value: was.was };
  }),
});

const isRefusal = (error: unknown): error is ApiError =>
  error instanceof ApiError && error.status >= 400 && error.status < 500;

/** What it says instead of a question, where there is nothing to confirm. */
function endOf(error: Error): { why: string; advice?: string | undefined } {
  if (error instanceof ApiError && rowStays(error)) return rowStaysWords(error);
  return {
    why: error.message,
    advice:
      (error instanceof ApiError ? error.detail?.suggestion : null) ??
      undefined,
  };
}

/** The foot of a panel that shows one send: Continue where it can go on, and Close. */
export function SendFooter({
  send,
  goOn,
  close,
}: {
  send: Chain | undefined;
  goOn: () => void;
  close: () => void;
}) {
  return (
    <div className="flex w-full flex-wrap gap-2 px-1">
      {send !== undefined && canContinue(send) && (
        <button
          type="button"
          className="mb-button primary flex-[1_1_10rem]"
          aria-haspopup="dialog"
          onClick={(event) => {
            if (event.detail <= 1) goOn();
          }}
        >
          Continue
        </button>
      )}
      <button
        type="button"
        className="mb-button flex-[1_1_10rem]"
        onClick={close}
      >
        Close
      </button>
    </div>
  );
}

/**
 * What goes on, and the yes to it. Nothing can be changed here: the api takes the
 * action, the row and the values from the first send.
 */
export function ContinueDialog({
  sendId,
  label,
  about,
  close,
  onSent,
}: {
  sendId: string;
  /** The action, in its own words. */
  label: string;
  about: About;
  close: () => void;
  /** It goes on, as a send of its own. */
  onSent: (sendId: string) => void;
}) {
  const client = useQueryClient();
  const person = usePersonOnScreen();
  // One press, however often it is confirmed: after a lost answer the same one finds
  // the send it queued, and queues no other.
  const [press] = useState(pressId);
  const params = { path: { id: sendId } };
  /** It was refused for good, so what the screen says of the send is read again. */
  const readAgain = () => {
    void client.invalidateQueries({ queryKey: ["sent"] });
    void client.invalidateQueries({
      queryKey: ["pages", "action_sends", sendId],
    });
  };
  const look = useQuery({
    queryKey: ["pages", "continue", press, person ?? null],
    queryFn: async () => {
      const answer = await api.POST("/api/v1/actions/sends/{id}/continue", {
        params: { ...params, query: { dry_run: true } },
        body: { press_id: press },
      });
      const told = await read(Promise.resolve(answer)).catch(
        (error: unknown) => {
          if (isRefusal(error)) readAgain();
          throw error;
        },
      );
      if (answer.response.headers.has(ANSWERED_FOR_HEADER))
        readFor(answer.response, person);
      return told;
    },
    // Nothing swaps what somebody is about to confirm, and it goes with the dialog.
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    gcTime: 0,
    meta: { keep: () => false },
  });
  const told = look.data?.continues;
  /** The row as a refused press brought it, and as it was seen before that. */
  const [held, setHeld] = useState<{ row: LeavingRow; before: LeavingRow }>();
  const [lost, setLost] = useState(false);
  const row = held?.row ?? look.data?.row;
  const write = useMutation({
    gcTime: 0,
    mutationFn: () =>
      read(
        api.POST("/api/v1/actions/sends/{id}/continue", {
          params,
          body: {
            press_id: press,
            ...(look.data?.confirm !== undefined && {
              confirm: look.data.confirm,
            }),
            ...(row !== undefined && { row_digest: row.digest }),
          },
        }),
      ),
    onError: (error) => {
      if (!isRefusal(error)) setLost(true);
      else if (asksForRow(error) && error.detail?.row !== undefined)
        setHeld({ row: error.detail.row, before: row ?? error.detail.row });
      else readAgain();
    },
    onSuccess: (result) => {
      void client.invalidateQueries({ queryKey: ["sent"] });
      if (result.send_id !== undefined) onSent(result.send_id);
      else close();
    },
  });
  const changedHands = useChangedHands(person);
  const asked = held === undefined ? look.dataUpdatedAt : write.submittedAt;
  const [seen, setSeen] = useState<number>();
  useEffect(() => {
    if (asked === 0) return;
    const timer = setTimeout(() => {
      setSeen(asked);
    }, READY_AFTER_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [asked]);
  const again = isRefusal(write.error) && asksForRow(write.error);
  const end = changedHands
    ? { why: "Someone else is signed in now. Reload the page." }
    : look.error
      ? endOf(look.error)
      : isRefusal(write.error) && !again
        ? endOf(write.error)
        : undefined;
  const deletes = look.data?.confirm !== undefined;
  const services = new Intl.ListFormat("en-GB").format(told?.services ?? []);
  const values = told?.fields ?? [];
  const before =
    held?.before ??
    (row && told && told.changed.length > 0
      ? beforeOf(row, told.changed)
      : undefined);
  const alert = lost
    ? "It may have been sent. Confirm again here: it is sent only once. Do not reload or close this first."
    : held !== undefined
      ? askedAgain(held.row, held.before, false)
      : row !== undefined && before !== undefined
        ? changedSince(row, before)
        : undefined;
  return (
    <SideSheet
      dialog
      label={`Continue ${label}`}
      heading={
        <h2 className="text-heading font-semibold break-words text-ink">
          Continue {label}
        </h2>
      }
      opener={null}
      onClose={close}
      footer={
        <>
          {end === undefined && told !== undefined && (
            <button
              type="button"
              className={`mb-button ${deletes ? "destructive" : "primary"}`}
              disabled={write.isPending || seen !== asked}
              onClick={(event) => {
                if (event.detail <= 1) write.mutate();
              }}
            >
              {write.isPending ? "Sending" : deletes ? "Delete" : "Confirm"}
            </button>
          )}
          <button
            type="button"
            className="mb-button"
            data-first
            onClick={close}
          >
            {end === undefined ? "Cancel" : "Close"}
          </button>
        </>
      }
    >
      {end !== undefined ? (
        <div role="alert" className="flex flex-col gap-2">
          <p className="font-semibold break-words text-ink">{end.why}</p>
          {end.advice !== undefined && (
            <p className="break-words text-ink-secondary">{end.advice}</p>
          )}
        </div>
      ) : told === undefined ? (
        <Loading what="what goes" />
      ) : (
        <div className="flex flex-col gap-5">
          <div className="flex flex-col gap-2">
            {alert !== undefined && (
              <p role="alert" className="font-semibold break-words text-ink">
                {alert}
              </p>
            )}
            {told.finished.length > 0 && (
              <p className="break-words text-ink">
                {doneAlready(told.finished)}
              </p>
            )}
            <p className="break-words text-ink-secondary">
              {deletes ? "This deletes something. It" : "It"} goes on from where
              it stopped, with what you first sent. It is sent to{" "}
              {services === "" ? "an outside service" : services} with your
              access and is logged.
            </p>
          </div>
          <ResultRows
            rows={[
              ...(about === null
                ? []
                : [
                    [
                      "For",
                      <RowName
                        key=""
                        name={row?.name ?? { text: about.name ?? null }}
                        was={held?.before.name?.text}
                        entityKey={about.key}
                      />,
                    ] as const,
                  ]),
              ...fieldRows(
                Object.fromEntries(
                  values.map(({ name, value }) => [name, value]),
                ),
                values as readonly Pick<
                  Action["fields"][number],
                  "name" | "type"
                >[],
                (name) => values.find((each) => each.name === name)?.unit,
              ).map(
                ([term, value, name]) =>
                  [term, <Said key={name} text={value} />, name] as const,
              ),
            ]}
          />
          {row !== undefined && row.columns.length > 0 && (
            <LeavingValues leaving={{ row, before }} />
          )}
        </div>
      )}
    </SideSheet>
  );
}
