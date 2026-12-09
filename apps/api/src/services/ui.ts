import { z } from "zod";
import { LINK_KINDS, type LinkKind, SECTIONS, type Ui } from "./ui-core.js";

export {
  DEFAULT_UI,
  LINK_KINDS,
  type LinkKind,
  SECTIONS,
  type Section,
  served,
  type Ui,
} from "./ui-core.js";

const linkKinds = Object.keys(LINK_KINDS) as [LinkKind, ...LinkKind[]];

/**
 * The block as `mb build` compiles it from shell.yml, with defaults filled.
 * Its shape is `Ui` from ui-core.ts, which the web app shares.
 */
export const uiSchema = z.strictObject({
  enabled: z.boolean(),
  sections: z.strictObject({ off: z.array(z.enum(SECTIONS)) }),
  links: z.partialRecord(z.enum(linkKinds), z.string().nullable()),
}) satisfies z.ZodType<Ui>;
