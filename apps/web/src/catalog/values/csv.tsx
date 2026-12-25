import { useEffect, useRef, useState } from "react";
import { usePersonOnScreen } from "../../api/account-reference";
import { api, read } from "../../api/client";
import { readFor } from "../../api/reader";
import type { paths } from "../../api/schema";
import { CsvButton } from "../../shell/csv-button";
import { saveFile } from "../../shell/save-file";

type Asked = NonNullable<
  paths["/api/v1/metrics/{name}/values"]["get"]["parameters"]["query"]
>;

/**
 * The rows of the view `href` names, as the api writes them. It runs them for
 * whoever the browser's session is when asked, so they are saved only when
 * that is the person on this screen.
 */
export function ValuesCsv({ name, href }: { name: string; href: string }) {
  const person = usePersonOnScreen();
  const request = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // A file asked for another view, or by another person, is not saved.
  useEffect(() => {
    setBusy(false);
    setError("");
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [name, href, person]);
  const save = async () => {
    if (request.current !== null) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError("");
    try {
      const query = Object.fromEntries(
        new URL(href, location.href).searchParams,
      ) as Asked;
      const answer = await api.GET("/api/v1/metrics/{name}/values", {
        params: { path: { name }, query },
        parseAs: "blob",
        signal: controller.signal,
      });
      readFor(answer.response, person);
      const file = await read<Blob>(Promise.resolve(answer));
      if (!controller.signal.aborted) saveFile(file, "values.csv");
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
    <span>
      <CsvButton
        busy={busy || person === undefined}
        press={() => void save()}
      />
      {error && <span role="alert">{error}</span>}
    </span>
  );
}
