import { useQueryClient } from "@tanstack/react-query";
import { useContext, useEffect, useRef, useState } from "react";
import { api, read } from "../../api/client";
import { materializePageCsv, type PageCsv } from "../page-csv";
import { PageDefinition } from "../definition-context";
import { saveFile } from "../../shell/save-file";
import { csvWithNotes } from "./csv";
import { DownloadMenu } from "./download-menu";

/** A block offers its CSV unless it or its page says `csv: false`. */
export function useCsvOffered(inputs: Readonly<Record<string, unknown>>) {
  // The context alone: every block asks, and not every host has a router.
  const page = useContext(PageDefinition);
  return typeof inputs.csv === "boolean" ? inputs.csv : (page?.csv ?? true);
}

/** A CSV the page holds every row of, written when it is asked for; without `text` the download is the image alone. */
export function DownloadText({
  name,
  text,
  waits = false,
}: {
  name: string;
  text: (() => string) | undefined;
  /** A part of the file is still being read. */
  waits?: boolean;
}) {
  if (text === undefined) return <DownloadMenu />;
  return (
    <DownloadMenu
      csv={{
        kind: "run",
        disabled: waits,
        run: () => {
          saveFile(
            new Blob([text()], { type: "text/csv;charset=utf-8" }),
            name,
          );
        },
      }}
    />
  );
}

const RESULT_CSV = /^\/api\/v1\/query-results\/([^/]+)\.csv$/u;

/** The api's own file, by the same audited request, with what it does not hold said in it. */
async function saveWithNotes(
  id: string,
  name: string,
  notes: readonly string[],
  signal: AbortSignal,
) {
  const body = await read(
    api.GET("/api/v1/query-results/{id}.csv", {
      params: { path: { id: decodeURIComponent(id) } },
      parseAs: "arrayBuffer",
      signal,
    }),
  );
  const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(body);
  signal.throwIfAborted();
  saveFile(
    new Blob([csvWithNotes(text, notes)], { type: "text/csv;charset=utf-8" }),
    name,
  );
}

/** A CSV the api writes; without one the download is the image alone. */
export function DownloadCsv({
  csv,
  name = "data.csv",
  notes = [],
}: {
  csv?: PageCsv;
  /** The file's name where this writes it, which is where it has notes. */
  name?: string;
  /** What the file does not hold, said in it. */
  notes?: readonly string[];
}) {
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
  if (csv === undefined) return <DownloadMenu />;
  if (typeof csv === "string" && (notes.length === 0 || !RESULT_CSV.test(csv)))
    return <DownloadMenu csv={{ kind: "link", href: csv }} />;
  const download = async () => {
    if (request.current !== null) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError("");
    try {
      const url =
        typeof csv === "string"
          ? csv
          : await materializePageCsv(client, csv, controller.signal);
      const id = RESULT_CSV.exec(url)?.[1];
      if (notes.length > 0 && id !== undefined)
        await saveWithNotes(id, name, notes, controller.signal);
      else {
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = "";
        anchor.click();
      }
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
      <DownloadMenu csv={{ kind: "run", busy, run: () => void download() }} />
      {error && <span role="alert">{error}</span>}
    </>
  );
}
