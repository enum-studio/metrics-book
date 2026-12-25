import { useQuery } from "@tanstack/react-query";
import { Check, Folder, Plus, SquarePlus } from "lucide-react";
import { useId, useRef, useState, type SubmitEvent } from "react";
import { Link } from "@tanstack/react-router";
import { Popover } from "../shell/popover";
import { choiceWords, sentence } from "../shell/text";
import { isBlockChoiceKey } from "../pages/filters";
import {
  folderRows,
  refusalText,
  savedQuery,
  useSavedActions,
} from "../saved/queries";
import { SPACE_TITLE } from "./title";
import { useFilterNameOf } from "../pages/value-names";
import "./space.css";

/**
 * Blocks about the person reading the page, an app's view among them: never put
 * in a space.
 */
const MEMBER_BLOCKS = new Set(["alerts", "app", "records"]);

/** What a block keeps of the page's filters, in a few words. */
export function filterWords(
  filters: Record<string, string | string[]>,
  nameOf: (value: string, filter: string) => string,
) {
  return Object.entries(filters)
    .map(([name, value]) =>
      isBlockChoiceKey(name)
        ? `By ${choiceWords(String(value))}`
        : `${sentence(name)}: ${(Array.isArray(value) ? value : [value]).map((one) => (one === "" ? "All" : Array.isArray(value) ? nameOf(one, name) : sentence(one))).join(", ")}`,
    )
    .join(" · ");
}

/**
 * Add to Your space on one block of a live page
 * (docs/specs/2026-12-10-your-space.md, Y1): pick a section, or make one,
 * and whether the block keeps the page's filters as they are now or follows
 * the page's own. The api finds the block at its place as this person sees
 * the page.
 */
export function AddBlock({
  page,
  place,
  name,
  filters,
  needs = false,
  inWords = false,
}: {
  page: string;
  place: string;
  name: string;
  /** The page's own filters as its address holds them now. */
  filters: Record<string, string | string[]>;
  /** The page reads nothing without one of them, so the block always keeps them. */
  needs?: boolean;
  /** A button that says what it does, where it stands under the block and not in its corner. */
  inWords?: boolean;
}) {
  const anchor = useRef<HTMLButtonElement>(null);
  const nameOf = useFilterNameOf();
  const field = useId();
  const keepId = useId();
  const [open, setOpen] = useState(false);
  const [section, setSection] = useState<string | null>(null);
  const [making, setMaking] = useState("");
  const set = Object.keys(filters).length > 0;
  const [keep, setKeep] = useState(set);
  const [added, setAdded] = useState<string | null>(null);
  const saved = useQuery({ ...savedQuery, enabled: open });
  const { addBlock, createFolder } = useSavedActions();
  if (MEMBER_BLOCKS.has(name)) return null;
  const folders = saved.data?.folders ?? [];
  const label = `Add ${sentence(name).toLowerCase()} to ${SPACE_TITLE}`;
  const submit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    let folder = section;
    let named = folders.find((one) => one.id === section)?.name ?? null;
    const fresh = making.trim();
    if (fresh !== "") {
      const made = await createFolder.mutateAsync({
        name: fresh,
        parent: null,
      });
      folder = made.id;
      named = made.name;
    }
    await addBlock.mutateAsync({
      page,
      place,
      filters: (keep || needs) && set ? filters : null,
      folder,
    });
    setAdded(named ?? SPACE_TITLE);
    setMaking("");
  };
  const failed = addBlock.error ?? createFolder.error;
  return (
    <>
      <button
        ref={anchor}
        type="button"
        className={inWords ? "mb-button" : "space-add"}
        aria-haspopup="dialog"
        aria-expanded={open}
        {...(!inWords && { "aria-label": label, title: label })}
        onClick={() => {
          addBlock.reset();
          createFolder.reset();
          setAdded(null);
          setKeep(set);
          setOpen(!open);
        }}
      >
        {inWords ? (
          `Add to ${SPACE_TITLE}`
        ) : (
          <SquarePlus size={15} strokeWidth={1.75} aria-hidden="true" />
        )}
      </button>
      <Popover
        anchor={anchor}
        open={open}
        title={`Add to ${SPACE_TITLE}`}
        onClose={() => {
          setOpen(false);
        }}
      >
        {added !== null ? (
          <div className="sv-pop">
            <p className="sv-note" role="status">
              <Check size={14} aria-hidden="true" className="inline" /> Added to{" "}
              {added}.
            </p>
            <Link
              to="/saved"
              className="mb-button"
              onClick={() => {
                setOpen(false);
              }}
            >
              Open {SPACE_TITLE}
            </Link>
          </div>
        ) : (
          <form
            className="sv-pop"
            onSubmit={(event) => {
              void submit(event).catch(() => undefined);
            }}
          >
            <p className="sv-head">Section</p>
            {folderRows(folders).map(({ folder, depth }) => (
              <button
                key={folder.id}
                type="button"
                className="opt-row sv-opt"
                data-depth={depth}
                aria-pressed={section === folder.id && making === ""}
                onClick={() => {
                  setSection(folder.id);
                  setMaking("");
                }}
              >
                <Folder size={15} aria-hidden="true" />
                <span className="truncate">{folder.name}</span>
              </button>
            ))}
            <label className="sr-only" htmlFor={field}>
              New section
            </label>
            <div className="sv-new">
              <Plus
                size={15}
                aria-hidden="true"
                className="shrink-0 self-center text-ink-muted"
              />
              <input
                id={field}
                className="field"
                maxLength={60}
                autoComplete="off"
                placeholder="New section, such as Monday morning"
                value={making}
                onChange={(event) => {
                  setMaking(event.target.value);
                }}
              />
            </div>
            {set && !needs && (
              <fieldset className="space-keep">
                <legend className="sv-head">Filters</legend>
                <label className="opt-row" htmlFor={`${keepId}-keep`}>
                  <input
                    id={`${keepId}-keep`}
                    type="radio"
                    name={keepId}
                    checked={keep}
                    onChange={() => {
                      setKeep(true);
                    }}
                  />
                  <span>
                    Keep these
                    <span className="sv-sub">
                      {filterWords(filters, nameOf)}
                    </span>
                  </span>
                </label>
                <label className="opt-row" htmlFor={`${keepId}-live`}>
                  <input
                    id={`${keepId}-live`}
                    type="radio"
                    name={keepId}
                    checked={!keep}
                    onChange={() => {
                      setKeep(false);
                    }}
                  />
                  <span>Follow the page&apos;s defaults</span>
                </label>
              </fieldset>
            )}
            <button
              type="submit"
              className="mb-button primary mt-2"
              disabled={addBlock.isPending || createFolder.isPending}
            >
              Add
            </button>
            {failed !== null && (
              <p className="sv-note" role="alert">
                {refusalText(failed, "That could not be added.")}
              </p>
            )}
          </form>
        )}
      </Popover>
    </>
  );
}
