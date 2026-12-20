import { useQueryClient } from "@tanstack/react-query";
import { useContext, useEffect, useRef, useState } from "react";
import { CsvButton, CsvLink } from "../../shell/csv-button";
import { materializePageCsv, type PageCsv } from "../page-csv";
import { PageDefinition } from "../definition-context";

/** A block offers its CSV unless it or its page says `csv: false`. */
export function useCsvOffered(inputs: Readonly<Record<string, unknown>>) {
  // The context alone: every block asks, and not every host has a router.
  const page = useContext(PageDefinition);
  return typeof inputs.csv === "boolean" ? inputs.csv : (page?.csv ?? true);
}

/** A CSV the page holds every row of, written when it is asked for. */
export function DownloadText({
  name,
  text,
  waits = false,
}: {
  name: string;
  text: () => string;
  /** A part of the file is still being read. */
  waits?: boolean;
}) {
  return (
    <CsvButton
      disabled={waits}
      onClick={() => {
        const url = URL.createObjectURL(
          new Blob([text()], { type: "text/csv;charset=utf-8" }),
        );
        const anchor = document.createElement("a");
        anchor.href = url;
        // A title may hold what no file name does.
        anchor.download = name.replace(/[\\/:*?"<>|]+/g, " ");
        anchor.click();
        URL.revokeObjectURL(url);
      }}
    />
  );
}

export function DownloadCsv({ csv }: { csv: PageCsv }) {
  const client = useQueryClient();
  const request = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    setBusy(false);
    setError("");
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [csv]);
  if (typeof csv === "string") return <CsvLink href={csv} />;
  const download = async () => {
    if (request.current !== null) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError("");
    try {
      const url = await materializePageCsv(client, csv, controller.signal);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = "";
      anchor.click();
    } catch (reason) {
      if (!controller.signal.aborted)
        setError(
          reason instanceof Error
            ? reason.message
            : "The download could not be prepared.",
        );
    } finally {
      if (request.current === controller) {
        request.current = null;
        setBusy(false);
      }
    }
  };
  return (
    <>
      <CsvButton busy={busy} onClick={() => void download()} />
      {error && <span role="alert">{error}</span>}
    </>
  );
}
