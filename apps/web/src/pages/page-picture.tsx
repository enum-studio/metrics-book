import {
  headerQuery,
  partNames,
  type PageHeader,
} from "@metrics-book/charts/page-queries";
import { queryOptions, useQuery } from "@tanstack/react-query";
import { api, read } from "../api/client";
import { initials } from "../shell/text";
import { scopedInput } from "./blocks/types";
import { pageRead } from "./data";
import type { EntityParameter } from "./entity";
import type { PageFilters } from "./filters";
import {
  pagePart,
  partSource,
  readKeyed,
  useBlockRead,
  type PartSource,
} from "./page-read";
import { usePhoto } from "./photo";

/**
 * The open entity's picture as its text, or null where it has none. No answer
 * is none too: a picture the reader may not see, or that failed, must neither
 * show an error nor fail a file.
 */
const pictureQuery = (
  { dataset, image }: { dataset: string; image: string },
  parameter: EntityParameter & { value: string },
  filters: PageFilters,
  exported: boolean,
  source?: PartSource,
) => {
  // The picture is the entity's own: another period or filter keeps it.
  const own = ["pages", "header-picture", dataset, image, parameter.value];
  return queryOptions<string | null>({
    ...readKeyed(own, source),
    placeholderData: (previous, previousQuery) =>
      own.every((part, at) => previousQuery?.queryKey[at] === part)
        ? previous
        : undefined,
    retry: false,
    queryFn: async ({ client, signal }) => {
      try {
        const answer = await (source === undefined
          ? pageRead(client, signal, () =>
              read(
                api.POST("/api/v1/query", {
                  signal,
                  body: {
                    dataset,
                    ...headerQuery(parameter.dimension, null, [image]),
                    limit: 2,
                    page_size: 2,
                    input: scopedInput(
                      exported
                        ? filters.input
                        : { ...filters.input, filters: [] },
                      parameter,
                    ),
                  },
                }),
              ),
            )
          : pagePart(client, source, partNames.entityImage, signal));
        const { fields, records } = answer.result;
        const value: unknown = records[0]?.[fields.indexOf("value_0")];
        return records.length === 1 &&
          typeof value === "string" &&
          !answer.masked_fields?.some(({ field }) => field === "value_0")
          ? value
          : null;
      } catch (error) {
        if (signal.aborted) throw error;
        return null;
      }
    },
  });
};

/** The open entity's picture beside its name, or its initials. Its place is held from the start. */
export function PagePicture({
  header,
  image,
  parameter,
  filters,
  exported,
  name,
}: {
  header: PageHeader;
  image: string;
  parameter: EntityParameter & { value: string };
  filters: PageFilters;
  exported: boolean;
  /** Undefined until it is read. */
  name: string | undefined;
}) {
  const block = useBlockRead();
  const query = pictureQuery(
    { dataset: header.dataset, image },
    parameter,
    filters,
    exported,
    partSource(block ?? undefined, partNames.entityImage),
  );
  const { data } = useQuery(
    block === null ? { ...query, enabled: false } : query,
  );
  const { canvas, shown, failed } = usePhoto(data ?? undefined);
  const none = data === null || failed;
  return (
    <span
      className="page-picture"
      data-page-picture={shown ? "photo" : none ? "initials" : ""}
      data-loading={shown || none ? undefined : ""}
      aria-hidden="true"
    >
      <canvas ref={canvas} hidden={!shown} />
      {none && !shown && initials(name ?? "")}
    </span>
  );
}
