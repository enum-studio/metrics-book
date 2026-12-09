import { docsLoader } from "@astrojs/starlight/loaders";
import { docsSchema } from "@astrojs/starlight/schema";
import { defineCollection } from "astro:content";
import { z } from "astro/zod";

// The "Using Metrics Book" pages (use/) also say which app screens they
// explain, their place in the group, their section of the app's Guides, and
// the one feature whose absence hides them. apps/cli/src/metrics_book/app_guides.py compiles them into the app's
// guide pages and refuses a page whose keys are wrong.
export const collections = {
  docs: defineCollection({
    loader: docsLoader(),
    schema: docsSchema({
      extend: z.object({
        screens: z.array(z.string().startsWith("/")).optional(),
        order: z.number().int().positive().optional(),
        section: z.enum(["start", "book", "read", "plan", "follow"]).optional(),
        feature: z.enum(["goals", "book"]).optional(),
        // The jobs the app's Guides overview lists under "Common jobs", each
        // naming the exact H2 of this page that covers it.
        jobs: z
          .array(
            z.strictObject({
              title: z.string().min(1),
              line: z.string().min(1),
              section: z.string().min(1),
            }),
          )
          .optional(),
      }),
    }),
  }),
};
