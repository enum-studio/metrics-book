import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { useChosenRead } from "../block-choices";
import { PageReadContext, pageReadQuery } from "../page-read";

const NO_READ = pageReadQuery("", {}, null, null);

/** Draws a block from `read`, which it starts itself where the read is its `own`. */
export function ChosenRead({
  read,
  own,
  children,
}: ReturnType<typeof useChosenRead> & { children: ReactNode }) {
  useQuery({
    ...(read ?? NO_READ),
    notifyOnChangeProps: [],
    ...(!own && { enabled: false }),
  });
  return (
    <PageReadContext.Provider value={read}>{children}</PageReadContext.Provider>
  );
}
