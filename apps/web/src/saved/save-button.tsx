import { KEY_NUMBERS_MAX } from "@metrics-book/charts/page-queries";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Check, Folder, FolderPlus, Pin, X } from "lucide-react";
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type SubmitEvent,
} from "react";
import { type PageAction, PageActions } from "../shell/page-actions";
import { Popover } from "../shell/popover";
import type { ResourceRef } from "../shell/resource-kind";
import { Loading } from "../shell/states";
import { meQuery } from "../shell/theme";
import {
  folderRows,
  refusalText,
  savedQuery,
  savedStateQuery,
  useSavedActions,
} from "./queries";
import { usePinMetric } from "./pin-metric";
import { saveNoticeRoom, useUndoNotice } from "./undo";
import "./saved.css";
import { SPACE_TITLE } from "../space/title";

/**
 * The header's Save button and popover (spec S1), declared through
 * PageActions so a narrow screen shows it in the top bar. It reads "Pinned",
 * "Saved" or "Save"; the popover pins, files in a folder, makes a folder and
 * removes.
 * A person only: the api refuses anyone else, so nobody else sees the button.
 */
export function SaveButton(props: ResourceRef) {
  const me = useQuery(meQuery);
  if (me.data?.kind !== "person") return null;
  return <PersonSaveButton {...props} />;
}

function PersonSaveButton({ kind, target, label }: ResourceRef) {
  const ref = { kind, target };
  const anchor = useRef<HTMLButtonElement | null>(null);
  const newName = useId();
  const [open, setOpen] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const state = useQuery(savedStateQuery(kind, target));
  const listing = useQuery({ ...savedQuery, enabled: open });
  const actions = useSavedActions();
  const metric = usePinMetric();
  const notice = useUndoNotice();
  const pinned = state.data?.pinned === true;
  const saved = state.data?.saved === true;
  const folders = listing.data?.folders ?? [];
  const where = saved
    ? (folders.find((each) => each.id === state.data?.folder_id)?.name ??
      "Saved")
    : "";

  const attempt = async (work: () => Promise<unknown>) => {
    setFailure(null);
    try {
      await work();
    } catch (error) {
      setFailure(refusalText(error, "That could not be saved."));
    }
  };
  const togglePin = () =>
    attempt(async () => {
      // A first pin takes several writes, so a second press waits for it.
      if (metric.pin.isPending || metric.unpin.isPending) return;
      if (kind === "metric" && pinned) {
        const removed = await metric.unpin.mutateAsync(target);
        notice.show(`Unpinned ${label}`, () =>
          metric.restore.mutateAsync(removed),
        );
      } else if (pinned) {
        await actions.unpin.mutateAsync(ref);
        notice.show(`Unpinned ${label}`, () => actions.pin.mutateAsync(ref));
      } else if (kind === "metric") {
        const { added, drawn } = await metric.pin.mutateAsync(target);
        notice.show(
          drawn
            ? `Pinned ${label} to your home`
            : `Pinned ${label} to your home. Home shows ${String(KEY_NUMBERS_MAX)} numbers, so this one shows its name only.`,
          () => metric.remove.mutateAsync(added),
        );
      } else {
        await actions.pin.mutateAsync(ref);
        notice.show(`Pinned ${label} to your home`, () =>
          actions.unpin.mutateAsync(ref),
        );
      }
    });
  const fileIn = (folder: string, name: string) =>
    attempt(async () => {
      const before = state.data?.saved === true ? state.data.folder_id : null;
      const was = state.data?.saved === true;
      await actions.file.mutateAsync({ ...ref, folder });
      setOpen(false);
      setDraft("");
      notice.show(`Saved ${label} in ${name}`, () =>
        was
          ? actions.file.mutateAsync({ ...ref, folder: before })
          : actions.unfile.mutateAsync(ref),
      );
    });
  const remove = () =>
    attempt(async () => {
      const before = state.data?.folder_id ?? null;
      const name = where;
      await actions.unfile.mutateAsync(ref);
      setOpen(false);
      notice.show(`Removed ${label} from ${name}`, () =>
        actions.file.mutateAsync({ ...ref, folder: before }),
      );
    });
  const create = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const name = draft.trim();
    if (name === "") return;
    void attempt(async () => {
      const made = await actions.createFolder.mutateAsync({
        name,
        parent: null,
      });
      await fileIn(made.id, made.name);
    });
  };

  // `P` pins directly, from the keyboard layer, when this header is on the page.
  const latest = useRef(togglePin);
  useEffect(() => {
    latest.current = togglePin;
  });
  useEffect(() => {
    const onCommand = (event: Event) => {
      if (
        event instanceof CustomEvent &&
        (event.detail as { action?: string }).action === "pin" &&
        state.data !== undefined
      )
        void latest.current();
    };
    window.addEventListener("mb:resource-command", onCommand);
    return () => {
      window.removeEventListener("mb:resource-command", onCommand);
    };
  }, [state.data]);

  const word = pinned ? "Pinned" : saved ? "Saved" : "Save";
  const title = pinned
    ? "Pinned to your home. P pins or unpins."
    : saved
      ? `Saved in ${where === "" ? "a section" : where}. P pins.`
      : "Pin it to your home or put it in a section of your space. P pins.";
  // Save is the page's own action: beside the heading from 1024 px, an icon in
  // the top bar below it. The popover anchors to whichever button was pressed.
  const pageActions = useMemo(
    (): readonly PageAction[] => [
      {
        kind: "save",
        label: word,
        pinned,
        saved,
        expanded: open,
        shortcut: "P",
        title,
        onSelect: (button) => {
          anchor.current = button;
          setFailure(null);
          setOpen(!open);
        },
      },
    ],
    [word, pinned, saved, open, title],
  );
  return (
    <>
      <PageActions actions={pageActions} />
      {failure !== null && (
        <span ref={saveNoticeRoom} role="alert" className="saved-fail">
          {failure}
        </span>
      )}
      {notice.element}
      <Popover
        anchor={anchor}
        open={open}
        title="Save"
        onClose={() => {
          setOpen(false);
        }}
      >
        <div className="sv-pop">
          <button
            type="button"
            className="opt-row"
            aria-pressed={pinned}
            onClick={() => void togglePin()}
          >
            <Pin size={15} aria-hidden="true" />
            <span>
              Pinned
              <span className="sv-sub">On your home, in your order</span>
            </span>
            {pinned && <Check size={16} className="opt-check" aria-hidden />}
          </button>
          <p className="sv-head">Section</p>
          {listing.isPending && <Loading what="your folders" />}
          {listing.isError && (
            <p role="alert" className="sv-note">
              {refusalText(listing.error, "Your folders could not be read.")}
            </p>
          )}
          {folderRows(folders).map(({ folder, depth }) => (
            <button
              key={folder.id}
              type="button"
              className="opt-row sv-opt"
              data-depth={depth}
              aria-pressed={saved && state.data?.folder_id === folder.id}
              onClick={() => void fileIn(folder.id, folder.name)}
            >
              <Folder size={15} aria-hidden="true" />
              <span className="truncate">{folder.name}</span>
              {saved && state.data?.folder_id === folder.id && (
                <Check size={16} className="opt-check" aria-hidden />
              )}
            </button>
          ))}
          {listing.isSuccess && folders.length === 0 && (
            <p className="sv-note">
              You have no folders yet. Name one below to file this in it.
            </p>
          )}
          <form className="sv-new" onSubmit={create}>
            <label className="sr-only" htmlFor={newName}>
              New section name
            </label>
            <input
              id={newName}
              className="field"
              placeholder="New section"
              maxLength={60}
              autoComplete="off"
              value={draft}
              onChange={(event) => {
                setDraft(event.target.value);
              }}
            />
            <button
              type="submit"
              className="mb-button primary"
              disabled={draft.trim() === ""}
            >
              <FolderPlus size={14} aria-hidden="true" />
              Add
            </button>
          </form>
          {failure !== null && (
            <p className="sv-note" role="alert">
              {failure}
            </p>
          )}
          {saved && (
            <button
              type="button"
              className="opt-row"
              onClick={() => void remove()}
            >
              <X size={15} aria-hidden="true" />
              <span>Remove from {where}</span>
            </button>
          )}
          <Link
            to="/saved"
            search={
              saved && state.data?.folder_id != null
                ? { folder: state.data.folder_id }
                : {}
            }
            className="link sv-all"
          >
            Open {SPACE_TITLE}
          </Link>
        </div>
      </Popover>
    </>
  );
}
