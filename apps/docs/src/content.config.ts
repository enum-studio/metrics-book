import { docsLoader } from "@astrojs/starlight/loaders";
import { docsSchema } from "@astrojs/starlight/schema";
import { defineCollection } from "astro:content";
import { z } from "astro/zod";

// The "Using Metrics Book" pages (use/) also say which app screens they
// explain, their place in the group, and the one feature whose absence hides
// them. apps/cli/src/metrics_book/app_guides.py compiles them into the app's
// guide pages and refuses a page whose keys are wrong.
export const collections = {
  docs: defineCollection({
    loader: docsLoader(),
    schema: docsSchema({
      extend: z.object({
        screens: z.array(z.string().startsWith("/")).optional(),
        order: z.number().int().positive().optional(),
        feature: z.enum(["goals"]).optional(),
      }),
    }),
  }),
};
