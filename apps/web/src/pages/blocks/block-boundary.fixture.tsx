import { QueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { createRoot } from "react-dom/client";
import { PreviewIdentity } from "../preview-context";
import { previewRoot } from "../preview-root";
import { watchPageSettled } from "../settled";
import { BlockBoundary } from "./block-boundary";

/*
 * A block that stops in the export renderer's own root, on a page whose data
 * has all answered. block-boundary-browser.test.ts serves it.
 */
const client = new QueryClient();
client.setQueryData(["pages", "page", "sales/overview"], {});

function Stops(): null {
  throw new Error("The chart stopped");
}
function Page() {
  useEffect(() => watchPageSettled(client), []);
  return (
    <PreviewIdentity.Provider value="person">
      <BlockBoundary asked={null}>
        <Stops />
      </BlockBoundary>
    </PreviewIdentity.Provider>
  );
}
const root = document.querySelector("#root");
if (root === null) throw new Error("No root");
createRoot(root).render(previewRoot(client, Page).element);
