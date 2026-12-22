import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import {
  ChevronDown,
  FileText,
  Presentation,
  MonitorPlay,
  FileDown,
} from "lucide-react";
import { api, read } from "../api/client";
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

function Download({
  file,
  path,
  format,
}: {
  file: Blob;
  path: string;
  format: DownloadFormat;
}) {
  const link = useRef<HTMLAnchorElement>(null);
  const downloaded = useRef<Blob | undefined>(undefined);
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
  }, [file]);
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

type ExportMenuProps = {
  signedIn: boolean;
  page: Page;
  filters: FilterSearch;
  theme: Theme;
  present: () => void;
};

export function ExportMenu(props: ExportMenuProps) {
  const context = JSON.stringify([
    props.signedIn,
    props.page.path,
    props.page.parameter?.value,
    props.theme,
    Object.entries(props.filters).sort(([a], [b]) => a.localeCompare(b)),
  ]);
  return <ContextExportMenu key={context} {...props} />;
}

function ContextExportMenu({
  signedIn,
  page,
  filters,
  theme,
  present,
}: ExportMenuProps) {
  const [format, setFormat] = useState<DownloadFormat>("markdown");
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const choicesId = useId();
  const request = useMutation({
    mutationFn: async (chosen: DownloadFormat) => {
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
      return exportResult(
        await read(Promise.resolve(answer)),
        answer.response.status,
      );
    },
  });
  const id = request.data?.kind === "pending" ? request.data.id : undefined;
  const poll = useQuery<ExportResult>({
    queryKey: ["pages", "export", id],
    enabled: id !== undefined,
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
      return exportResult(
        await read(Promise.resolve(answer)),
        answer.response.status,
      );
    },
  });
  const formats = page.exports.filter(
    (chosen): chosen is PageFormat =>
      chosen !== "png" &&
      (signedIn || chosen === "markdown" || chosen === "present"),
  );
  if (!formats.length) return null;
  const result = id === undefined ? request.data : poll.data;
  const error = request.error ?? poll.error;
  const pending =
    request.isPending ||
    (id !== undefined && result?.kind !== "file" && error === null);
  // One format needs no menu: the button names what it does, and gives way to
  // the file's own link once that is ready.
  const [only] = formats;
  if (formats.length === 1 && only !== undefined)
    return (
      <div
        className="relative flex flex-wrap items-center gap-2"
        data-export-menu
      >
        {result?.kind === "file" ? (
          <Download
            key={request.submittedAt}
            file={result.file}
            path={page.path}
            format={format}
          />
        ) : (
          <button
            type="button"
            className="mb-button"
            disabled={pending}
            onClick={() => {
              if (only === "present") {
                present();
                return;
              }
              setFormat(only);
              request.mutate(only);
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
        <Refused error={error} />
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
                  setFormat(chosen);
                  request.mutate(chosen);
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
      <Refused error={error} />
      {result?.kind === "file" && (
        <Download
          key={request.submittedAt}
          file={result.file}
          path={page.path}
          format={format}
        />
      )}
    </div>
  );
}
