import {
  Download,
  FileSpreadsheet,
  Image as ImageIcon,
  LoaderCircle,
} from "lucide-react";
import { blockViewOf } from "@metrics-book/charts/block-view";
import {
  createContext,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Refused } from "../../admin/ui";
import { Popover } from "../../shell/popover";
import { BlockChoicesContext } from "../block-choices";
import { Presenting, PreviewIdentity } from "../preview-context";
import {
  blockPicture,
  PictureScope,
  PicturedBlock,
  pictureBox,
  pictureWidth,
} from "./block-image";
import { saveFile } from "../../shell/save-file";

/** What the menu's CSV item does: write or fetch the file, or follow its link. */
export type CsvChoice =
  | {
      kind: "run";
      run: () => void;
      /** The file is being prepared. */
      busy?: boolean;
      /** A part of the file is still being read. */
      disabled?: boolean;
    }
  | { kind: "link"; href: string; name?: string };

/** Told of each download a block draws itself, so it gets no second one above it. Returns the release. */
export const MenuDrawn = createContext<(() => () => void) | undefined>(
  undefined,
);

/**
 * A block's download: one icon, named "Download", that opens the ways this
 * block offers its numbers. Download CSV is the file as before; Download
 * image is a picture of the block as its reader sees it, drawn on the server
 * as the page's PDF is, for a signed-in person on the page on screen. With
 * one way the menu still opens, so the icon always does the same. An export
 * and a stored preview have nobody to press it, so they draw no icon.
 */
export function DownloadMenu({ csv }: { csv?: CsvChoice }) {
  const scope = useContext(PictureScope);
  const pictured = useContext(PicturedBlock);
  const { shown } = useContext(BlockChoicesContext);
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const choicesId = useId();
  const request = useRef<AbortController | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  // A picture asked for a page, filters or block no longer shown is not saved.
  const asked = JSON.stringify([scope, pictured?.place]);
  useEffect(() => {
    setPreparing(false);
    setError(null);
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [asked]);
  const csvBusy = csv?.kind === "run" && csv.busy === true;
  const busy = preparing || csvBusy;
  const label = preparing
    ? "Preparing image…"
    : csvBusy
      ? "Preparing CSV…"
      : "Download";
  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };
  const picture = async () => {
    if (scope === undefined || pictured === undefined) return;
    if (request.current !== null) return;
    const controller = new AbortController();
    request.current = controller;
    setPreparing(true);
    setError(null);
    try {
      // The width the reader sees the block at, so the picture lays it out so.
      const width = pictureWidth(pictureBox(trigger.current, pictured.place));
      const file = await blockPicture(
        scope,
        pictured.place,
        width,
        // How the reader has the block now: its metric, view, sort.
        Object.fromEntries(
          [...(shown ?? [])].filter(
            ([key]) => blockViewOf(key)?.place === pictured.place,
          ),
        ),
        controller.signal,
      );
      if (controller.signal.aborted) return;
      saveFile(file, `${pictured.name}.png`);
      setOpen(false);
    } catch (reason) {
      if (!controller.signal.aborted)
        setError(
          reason instanceof Error
            ? reason
            : new Error("The image could not be prepared."),
        );
    } finally {
      if (request.current === controller) {
        request.current = null;
        setPreparing(false);
      }
    }
  };
  const previewed = useContext(PreviewIdentity) !== undefined;
  // Present shows the page to a room, with nothing to press on a block.
  const presenting = useContext(Presenting);
  // Nothing to offer: no picture here and no file.
  const offers =
    !previewed &&
    !presenting &&
    (csv !== undefined || (scope !== undefined && pictured !== undefined));
  const drawn = useContext(MenuDrawn);
  useLayoutEffect(() => (offers ? drawn?.() : undefined), [offers, drawn]);
  // A slide's notes name the file of a table too long for the slide: they read
  // this link (page_powerpoint_capture.py), which nobody sees.
  if (previewed && csv?.kind === "link")
    return <a hidden href={csv.href} download="" data-csv="" />;
  if (!offers) return null;
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="icon-button disabled:cursor-default disabled:opacity-50"
        data-screen-only=""
        data-download=""
        aria-label={label}
        title={label}
        aria-haspopup="dialog"
        aria-controls={open ? choicesId : undefined}
        aria-expanded={open}
        onClick={() => {
          setOpen(!open);
        }}
      >
        {busy ? (
          <LoaderCircle size={15} className="animate-spin" aria-hidden="true" />
        ) : (
          <Download size={15} aria-hidden="true" />
        )}
      </button>
      {/* The icon turns for the eye; this says it. */}
      {preparing && (
        <p role="status" className="sr-only">
          Preparing image…
        </p>
      )}
      {!open && <Refused error={error} />}
      <Popover
        anchor={trigger}
        open={open}
        title="Download"
        onClose={() => {
          setOpen(false);
        }}
      >
        <div id={choicesId} role="group" aria-label="Download formats">
          {scope !== undefined && pictured !== undefined && (
            <button
              type="button"
              className="opt-row"
              data-image=""
              disabled={preparing}
              onClick={() => void picture()}
            >
              {preparing ? (
                <LoaderCircle
                  size={16}
                  className="animate-spin"
                  aria-hidden="true"
                />
              ) : (
                <ImageIcon size={16} aria-hidden="true" />
              )}
              {preparing ? "Preparing image…" : "Download image"}
            </button>
          )}
          {csv === undefined ? null : csv.kind === "link" ? (
            <a
              className="opt-row"
              href={csv.href}
              download={csv.name ?? ""}
              data-csv=""
              onClick={close}
            >
              <FileSpreadsheet size={16} aria-hidden="true" />
              Download CSV
            </a>
          ) : (
            <button
              type="button"
              className="opt-row"
              data-csv=""
              disabled={csv.disabled === true || csvBusy}
              onClick={() => {
                close();
                csv.run();
              }}
            >
              <FileSpreadsheet size={16} aria-hidden="true" />
              {csvBusy ? "Preparing CSV…" : "Download CSV"}
            </button>
          )}
          <Refused error={error} />
        </div>
      </Popover>
    </>
  );
}
