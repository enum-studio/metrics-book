import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { materializePageCsv, type PageCsv } from "../page-csv";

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
    <button
      type="button"
      className="mb-button"
      data-screen-only=""
      disabled={waits}
      onClick={() => {
        const url = URL.createObjectURL(
          new Blob([text()], { type: "text/csv;charset=utf-8" }),
        );
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = name;
        anchor.click();
        URL.revokeObjectURL(url);
      }}
    >
      Download CSV
    </button>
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
  if (typeof csv === "string")
    return (
      <a className="mb-button" href={csv} download data-screen-only="">
        Download CSV
      </a>
    );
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
      <button
        type="button"
        className="mb-button"
        data-screen-only=""
        disabled={busy}
        onClick={() => void download()}
      >
        {busy ? "Preparing CSV…" : "Download CSV"}
      </button>
      {error && <span role="alert">{error}</span>}
    </>
  );
}
