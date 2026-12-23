import { z } from "zod";

/**
 * What an app's own server says of the work that waits for its people, and what
 * it and they read back (docs/specs/2026-12-23-apps-and-their-contracts.md, D9
 * and D10). The checks of the app_work table decide what is valid.
 */

/** Text of one line as Postgres holds it. */
const line = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine(
      (value) =>
        value.trim() !== "" && value.isWellFormed() && !/\p{Cc}/u.test(value),
      "Use well-formed text without control characters.",
    );

export const appWorkKey = line(200);

export const appWorkInput = z.strictObject({
  /** The people it waits for: by id, or everyone who holds a permission of the app. */
  for: z.union([
    z.strictObject({
      /** Ids as GET /api/v1/apps/{name}/people gives them. */
      people: z.array(line(256)).min(1).max(50),
    }),
    z.strictObject({
      permission: line(256),
      /** Only those whose assigned values hold one of these, for each name. */
      where: z
        .record(line(256), z.array(line(1024)).min(1).max(100))
        .optional(),
    }),
  ]),
  /** Plain text, shown beside the app's name. */
  title: line(140)
    .refine(
      // Marks that turn the direction of text would reorder the words around it.
      (value) => !/[\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u.test(value),
      "Use one line, without marks that turn the direction of text.",
    )
    .refine(
      // A mail client makes a link of one, under our own name.
      (value) => !/:\/\/|www\./iu.test(value),
      "Take the web address (:// or www.) out of the title. The way to the piece is what open names.",
    ),
  /** What it opens: a name under the app's `opens`, and the key that goes in its path. */
  open: z.strictObject({ name: line(256), key: line(200).optional() }),
  /** The day it is due. */
  due: z.iso
    .date()
    // Postgres has no year zero.
    .refine((day) => !day.startsWith("0000"), "Use a real year.")
    .optional(),
});
export type AppWorkInput = z.infer<typeof appWorkInput>;

export const appWorkAnswer = z.object({
  app: z.string(),
  work: z.string(),
  key: z.string(),
  /** Whether it waits now. */
  waiting: z.boolean(),
});
export type AppWorkAnswer = z.infer<typeof appWorkAnswer>;

export const appPeopleAnswer = z.object({
  people: z.array(
    z.object({
      id: z.string(),
      /** Never an address: a person without a name of their own has a neutral word. */
      name: z.string(),
      /** All they hold in this app. */
      permissions: z.array(z.string()),
    }),
  ),
  /** False when more people have access here than were looked at. */
  complete: z.boolean(),
});
export type AppPeopleAnswer = z.infer<typeof appPeopleAnswer>;

export const myWorkAnswer = z.object({
  /** The earliest due first, then the oldest; at most 200. */
  items: z.array(
    z.object({
      app: z.string(),
      app_label: z.string(),
      work: z.string(),
      /** The work's name in the app's file. */
      label: z.string(),
      screen: z.string(),
      title: z.string(),
      due: z.string().nullable(),
      open: z.object({ name: z.string(), key: z.string().nullable() }),
      /** The address here that opens it. */
      link: z.string(),
    }),
  ),
  /** How many wait on each screen, the ones past the list included. */
  counts: z.array(
    z.object({
      app: z.string(),
      screen: z.string(),
      count: z.number().int().positive(),
    }),
  ),
});
export type MyWorkAnswer = z.infer<typeof myWorkAnswer>;
