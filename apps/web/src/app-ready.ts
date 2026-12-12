/**
 * The app's script is async (vite.config.ts): it can run before the parser
 * has reached #root, and before the head's style sheets are in. The app
 * draws, and its charts measure, once both are, as a deferred script would.
 */

/** How long the app waits for a style sheet that neither loads nor fails. */
export const SHEET_WAIT_MS = 3_000;

/** Whether the browser is done with a sheet: loaded, or fetched and failed. */
function settled(link: HTMLLinkElement): boolean {
  if (link.sheet !== null) return true;
  // A sheet that failed before the app ran fires nothing more: its fetch is
  // already on the performance timeline.
  return (
    link.href !== "" &&
    performance.getEntriesByName(link.href, "resource").length > 0
  );
}

function sheetsIn(): Promise<void> {
  const waiting = [
    ...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]'),
  ].filter((link) => !settled(link));
  if (waiting.length === 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let left = waiting.length;
    const timer = setTimeout(resolve, SHEET_WAIT_MS);
    const done = () => {
      left -= 1;
      if (left > 0) return;
      clearTimeout(timer);
      resolve();
    };
    for (const link of waiting) {
      link.addEventListener("load", done, { once: true });
      link.addEventListener("error", done, { once: true });
    }
  });
}

/** The #root element, once it is parsed and the head's style sheets are in. */
export async function appRoot(): Promise<HTMLElement> {
  const element = await new Promise<HTMLElement>((resolve, reject) => {
    const take = () => {
      const found = document.getElementById("root");
      if (found === null) reject(new Error("index.html has no #root element"));
      else resolve(found);
    };
    if (
      document.getElementById("root") === null &&
      document.readyState === "loading"
    )
      document.addEventListener("DOMContentLoaded", take, { once: true });
    else take();
  });
  await sheetsIn();
  return element;
}
