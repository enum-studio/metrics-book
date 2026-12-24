import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  createContext,
  type ReactNode,
  type RefObject,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  ChevronDown,
  FileText,
  Presentation,
  MonitorPlay,
  FileDown,
  X,
} from "lucide-react";
import { accountQueryReference } from "../api/account-reference";
import { api, read } from "../api/client";
import { ANSWERED_FOR_HEADER, onReader } from "../api/reader";
import { Popover } from "../shell/popover";
import { Refused } from "../admin/ui";
import type { Theme } from "../shell/theme";
import type { Page } from "./data";
import type { FilterSearch } from "./filters";
import type { ExportFormat } from "./export-formats";

/** What the page's Export menu offers: a picture is a block's, from its own download. */
type PageFormat = Exclude<ExportFormat, "png">;
type DownloadFormat = Exclude<PageFormat, "present">;
type ExportResult =
  { kind: "file"; file: Blob } | { kind: "pending"; id: string };
const LABELS = {
  present: "Present",
  markdown: "Markdown",
  pdf: "PDF",
  pptx: "PowerPoint",
};

export async function exportResult(
  file: Blob,
  status: number,
): Promise<ExportResult> {
  if (status !== 202) return { kind: "file", file };
  const pending: unknown = JSON.parse(await file.text());
  if (
    typeof pending !== "object" ||
    pending === null ||
    !("export_id" in pending) ||
    typeof pending.export_id !== "string" ||
    !("status" in pending)
  )
    throw new Error("The export returned an invalid status.");
  if (pending.status === "failed")
    throw new Error(
      "reason" in pending && pending.reason === "too_large"
        ? "This is too large to draw. Narrow the filters, or download the CSV."
        : "The export failed. Please try again.",
    );
  if (pending.status !== "pending" && pending.status !== "running")
    throw new Error("The export returned an invalid status.");
  return { kind: "pending", id: pending.export_id };
}

/** The person in `kind:id:access_version`: a new access version is the same one. */
const personOf = (reader: string) => reader.split(":", 2).join(":");

/**
 * Whom an export answer was read for. Throws for anyone but `person`, and for
 * a file or a job that names nobody, as an open app does (apps/calls.ts,
 * `answeredFor`). A refusal that names nobody stands.
 */
export function readFor(answer: Response, person: string | undefined) {
  const reader = answer.headers.get(ANSWERED_FOR_HEADER);
  const named = reader === null ? undefined : personOf(reader);
  if (
    named === undefined ? answer.ok : person !== undefined && named !== person
  )
    throw new Error(
      "The export was not read for the person on this screen. Reload the page.",
    );
  return named;
}

function Download({
  file,
  path,
  format,
  downloaded,
}: {
  file: Blob;
  path: string;
  format: DownloadFormat;
  /** The file already saved: a link drawn again does not save it twice. */
  downloaded: RefObject<Blob | undefined>;
}) {
  const link = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    const anchor = link.current;
    if (!anchor) return;
    const url = URL.createObjectURL(file);
    anchor.href = url;
    if (downloaded.current !== file) {
      downloaded.current = file;
      anchor.click();
    }
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [file, downloaded]);
  return (
    <a
      ref={link}
      className="mb-button"
      download={`${path.replaceAll("/", "-")}.${format === "markdown" ? "md" : format}`}
    >
      Download {LABELS[format]}
    </a>
  );
}

type Asked = {
  signedIn: boolean;
  page: Page;
  filters: FilterSearch;
  theme: Theme;
};
type ExportMenuProps = Asked & { present: () => void };

/**
 * The export asked for: its file or refusal, held until what it was made of
 * changes, or the browser is another person's.
 */
function useExportJob({ signedIn, page, filters, theme }: Asked) {
  const client = useQueryClient();
  // From the cache only: the page asks for the account.
  const { data: account } = useQuery({
    ...accountQueryReference,
    enabled: false,
  });
  const person = account && `${account.kind}:${account.id}`;
  const context = JSON.stringify([
    signedIn,
    person,
    page.path,
    page.parameter?.value,
    theme,
    Object.entries(filters).sort(([a], [b]) => a.localeCompare(b)),
  ]);
  const request = useMutation({
    mutationFn: async ({
      chosen,
      person,
    }: {
      chosen: DownloadFormat;
      context: string;
      person: string | undefined;
    }) => {
      const answer = await api.POST("/api/v1/pages/{path}/export", {
        params: { path: { path: page.path } },
        body: {
          format: chosen,
          filters: { ...filters },
          theme,
          ...(page.parameter === null
            ? {}
            : { parameter: page.parameter.value }),
        },
        parseAs: "blob",
      });
      const named = readFor(answer.response, person);
      const result = await exportResult(
        await read(Promise.resolve(answer)),
        answer.response.status,
      );
      return { ...result, person: named };
    },
  });
  const mine = request.variables?.context === context;
  // What was asked of a page that has since changed is dropped for good.
  const stale = request.variables !== undefined && !mine;
  const { reset, mutate } = request;
  useLayoutEffect(() => {
    if (stale) reset();
  }, [stale, reset]);
  // Whom the export is held for: the person on screen when it was asked, or
  // else whom its first answer named.
  const heldFor = request.variables?.person ?? request.data?.person;
  // An answer for another person, anywhere in the tab: the browser has changed
  // hands, so what is held goes and the account is asked again.
  useLayoutEffect(() => {
    if (heldFor === undefined) return;
    return onReader((reader) => {
      if (personOf(reader) === heldFor) return;
      reset();
      void client.invalidateQueries({
        queryKey: accountQueryReference.queryKey,
      });
    });
  }, [heldFor, reset, client]);
  const id =
    mine && request.data?.kind === "pending" ? request.data.id : undefined;
  const poll = useQuery<ExportResult>({
    queryKey: ["pages", "export", id],
    enabled: id !== undefined,
    // An export is one file: a new version of the data or a return to the tab
    // never asks for it again, so it is never saved twice.
    staleTime: "static",
    retry: false,
    refetchInterval: (query) =>
      query.state.error === null && query.state.data?.kind !== "file"
        ? 1000
        : false,
    queryFn: async ({ signal }) => {
      if (id === undefined) throw new Error("No export is pending.");
      const answer = await api.GET("/api/v1/page-exports/{id}", {
        params: { path: { id } },
        parseAs: "blob",
        signal,
      });
      readFor(answer.response, heldFor);
      return exportResult(
        await read(Promise.resolve(answer)),
        answer.response.status,
      );
    },
  });
  const downloaded = useRef<Blob | undefined>(undefined);
  const result = !mine
    ? undefined
    : id === undefined
      ? request.data
      : poll.data;
  const error = mine ? (request.error ?? poll.error) : null;
  return {
    context,
    format: request.variables?.chosen ?? "markdown",
    asked: request.submittedAt,
    result,
    error,
    pending:
      mine &&
      (request.isPending ||
        (id !== undefined && result?.kind !== "file" && error === null)),
    start: (chosen: DownloadFormat) => {
      mutate({ chosen, context, person });
    },
    /** Takes a refusal or a ready file off the screen. */
    dismiss: reset,
    downloaded,
  };
}

const HeldExport = createContext<ReturnType<typeof useExportJob> | null>(null);

/**
 * Holds the page's export above where its layout draws the menu: a width that
 * moves the menu mounts it again, and the wait, the file or the refusal stays.
 */
export function ExportHold({
  children,
  ...asked
}: Asked & { children: ReactNode }) {
  return (
    <HeldExport.Provider value={useExportJob(asked)}>
      {children}
    </HeldExport.Provider>
  );
}

export function ExportMenu(props: ExportMenuProps) {
  const job = useContext(HeldExport);
  // Drawn with nothing above it, it holds its own.
  if (job === null)
    return (
      <ExportHold {...props}>
        <ExportMenu {...props} />
      </ExportHold>
    );
  return <ContextExportMenu key={job.context} {...props} job={job} />;
}

/** A refusal or a ready file, with the button that takes it away. */
function Notice({
  kind,
  dismiss,
  children,
}: {
  kind: "refused" | "ready";
  dismiss: () => void;
  children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 items-center gap-1" data-export-notice={kind}>
      {children}
      <button
        type="button"
        className="icon-button"
        aria-label={kind === "refused" ? "Dismiss error" : "Dismiss download"}
        onClick={dismiss}
      >
        <X size={16} aria-hidden="true" />
      </button>
    </div>
  );
}

function ContextExportMenu({
  signedIn,
  page,
  present,
  job,
}: ExportMenuProps & { job: ReturnType<typeof useExportJob> }) {
  const [open, setOpen] = useState(false);
  /** The menu's button, or the one button of a single format. */
  const trigger = useRef<HTMLButtonElement>(null);
  const choicesId = useId();
  const { format, result, error, pending } = job;

  // After a dismissal the focus goes to the export's own button, which a
  // single format draws again only once its file's link has gone.
  const dismissed = useRef(false);
  useLayoutEffect(() => {
    if (!dismissed.current || error !== null || result !== undefined) return;
    dismissed.current = false;
    const button = trigger.current;
    button?.focus({ preventScroll: true });
    // A phone's folded strip hides it: its one button stands for it.
    if (document.activeElement !== button)
      button
        ?.closest("[data-strip-end]")
        ?.querySelector<HTMLElement>("[data-strip-more]")
        ?.focus({ preventScroll: true });
  });
  const dismiss = () => {
    dismissed.current = true;
    job.dismiss();
  };
  const refusal = error !== null && (
    <Notice kind="refused" dismiss={dismiss}>
      <Refused error={error} />
    </Notice>
  );
  const file = result?.kind === "file" && (
    <Notice kind="ready" dismiss={dismiss}>
      <Download
        key={job.asked}
        file={result.file}
        path={page.path}
        format={format}
        downloaded={job.downloaded}
      />
    </Notice>
  );
  const formats = page.exports.filter(
    (chosen): chosen is PageFormat =>
      chosen !== "png" &&
      (signedIn || chosen === "markdown" || chosen === "present"),
  );
  if (!formats.length) return null;
  // One format needs no menu: the button names what it does, and gives way to
  // the file's own link once that is ready.
  const [only] = formats;
  if (formats.length === 1 && only !== undefined)
    return (
      <div
        className="relative flex flex-wrap items-center gap-2"
        data-export-menu
      >
        {file || (
          <button
            type="button"
            className="mb-button"
            ref={trigger}
            disabled={pending}
            onClick={() => {
              if (only === "present") {
                present();
                return;
              }
              job.start(only);
            }}
          >
            <FileDown
              size={16}
              aria-hidden="true"
              className="button-icon hidden"
            />
            <span className="button-words">
              {only === "present" ? LABELS.present : `Download ${LABELS[only]}`}
            </span>
          </button>
        )}
        {pending && <p role="status">Preparing {LABELS[format]}…</p>}
        {refusal}
      </div>
    );
  return (
    // Popover closes itself on focus leaving its panel, Escape and an outside
    // pointer. Its panel renders under body, so a blur check here would close
    // it the moment it moves focus in.
    <div
      className="relative flex flex-wrap items-center gap-2"
      data-export-menu
    >
      <button
        type="button"
        className="mb-button"
        ref={trigger}
        aria-haspopup="dialog"
        aria-controls={open ? choicesId : undefined}
        aria-expanded={open}
        onClick={() => {
          setOpen(!open);
        }}
      >
        <FileDown size={16} aria-hidden="true" className="button-icon hidden" />
        <span className="button-words">Export</span>
        <ChevronDown size={16} aria-hidden="true" />
      </button>
      <Popover
        anchor={trigger}
        open={open}
        title="Export"
        onClose={() => {
          setOpen(false);
        }}
      >
        <div id={choicesId} role="group" aria-label="Export formats">
          {formats.map((chosen) => {
            const Icon = {
              present: MonitorPlay,
              markdown: FileText,
              pdf: FileDown,
              pptx: Presentation,
            }[chosen];
            return (
              <button
                key={chosen}
                type="button"
                className="opt-row"
                disabled={pending}
                onClick={() => {
                  setOpen(false);
                  trigger.current?.focus();
                  if (chosen === "present") {
                    present();
                    return;
                  }
                  job.start(chosen);
                }}
              >
                <Icon size={16} aria-hidden="true" />
                {LABELS[chosen]}
              </button>
            );
          })}
        </div>
      </Popover>
      {pending && <p role="status">Preparing {LABELS[format]}…</p>}
      {refusal}
      {file}
    </div>
  );
}
