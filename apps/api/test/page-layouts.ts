/**
 * The core's two layouts as mb build resolves them into the page catalog
 * (packages/layouts/README.md): the `layout_definition` every catalog page holds.
 */
import type { LayoutDefinition } from "../src/access/page-catalog.js";

export const STANDARD_LAYOUT: LayoutDefinition = {
  name: "standard",
  widths: {
    desktop: {
      top: [
        {
          row: "controls",
          sticky: true,
          scroll: "wrap",
          class: [],
          start: ["filters", "views"],
          middle: [],
          end: ["freshness", "actions"],
        },
        {
          row: "heading",
          sticky: false,
          scroll: "wrap",
          class: [],
          start: ["title", "tabs"],
          middle: [],
          end: [],
        },
      ],
      body: {
        scroll: "page",
      },
      below: ["questions"],
      top_bar: [],
      parts: {
        title: {
          size: "title",
          subtitle: "hint",
          crumb: "above",
          facts: "line",
        },
        tabs: {},
        filters: {
          order: "period_first",
          name_when_stuck: true,
        },
        views: {},
        freshness: {
          size: "chip",
        },
        actions: {
          labels: "auto",
          counts: "shown",
        },
        questions: {},
      },
    },
    tablet: {
      top: [
        {
          row: "controls",
          sticky: true,
          scroll: "wrap",
          class: [],
          start: ["filters", "views"],
          middle: [],
          end: ["freshness", "actions"],
        },
        {
          row: "heading",
          sticky: false,
          scroll: "wrap",
          class: [],
          start: ["title"],
          middle: [],
          end: [],
        },
        {
          row: "tabs",
          sticky: false,
          scroll: "wrap",
          class: [],
          start: ["tabs"],
          middle: [],
          end: [],
        },
      ],
      body: {
        scroll: "page",
      },
      below: ["questions"],
      top_bar: ["actions.save"],
      parts: {
        title: {
          size: "title",
          subtitle: "hint",
          crumb: "above",
          facts: "line",
        },
        tabs: {},
        filters: {
          order: "period_first",
          name_when_stuck: true,
        },
        views: {},
        freshness: {
          size: "chip",
        },
        actions: {
          labels: "auto",
          counts: "shown",
        },
        questions: {},
      },
    },
    phone: {
      top: [
        {
          row: "controls",
          sticky: false,
          scroll: "sideways",
          class: [],
          start: ["filters", "views", "freshness"],
          middle: [],
          end: ["actions"],
        },
        {
          row: "heading",
          sticky: false,
          scroll: "wrap",
          class: [],
          start: ["title"],
          middle: [],
          end: [],
        },
        {
          row: "tabs",
          sticky: false,
          scroll: "wrap",
          class: [],
          start: ["tabs"],
          middle: [],
          end: [],
        },
      ],
      body: {
        scroll: "page",
      },
      below: ["questions"],
      top_bar: ["actions.save"],
      parts: {
        title: {
          size: "title",
          subtitle: "hint",
          crumb: "above",
          facts: "line",
        },
        tabs: {},
        filters: {
          order: "period_first",
          name_when_stuck: true,
        },
        views: {},
        freshness: {
          size: "chip",
        },
        actions: {
          labels: "icons",
          counts: "hidden",
        },
        questions: {},
      },
    },
  },
};

export const FILL_LAYOUT: LayoutDefinition = {
  name: "fill",
  widths: {
    desktop: {
      top: [
        {
          row: "bar",
          sticky: false,
          scroll: "wrap",
          class: ["mb-bar"],
          start: ["title", "tabs"],
          middle: ["filters", "views", "freshness"],
          end: ["actions"],
        },
      ],
      body: {
        scroll: "block",
      },
      below: [],
      top_bar: [],
      parts: {
        title: {
          size: "heading",
          subtitle: "hint",
          crumb: "inline",
          facts: "inline",
        },
        tabs: {},
        filters: {
          order: "as_listed",
          name_when_stuck: false,
        },
        views: {},
        freshness: {
          size: "chip",
        },
        actions: {
          labels: "words",
          counts: "shown",
        },
        questions: {},
      },
    },
    tablet: {
      top: [
        {
          row: "bar",
          sticky: false,
          scroll: "wrap",
          class: ["mb-bar"],
          start: ["title", "tabs"],
          middle: ["filters", "views", "freshness"],
          end: ["actions"],
        },
      ],
      body: {
        scroll: "block",
      },
      below: [],
      top_bar: ["actions.save"],
      parts: {
        title: {
          size: "heading",
          subtitle: "hint",
          crumb: "inline",
          facts: "inline",
        },
        tabs: {},
        filters: {
          order: "as_listed",
          name_when_stuck: false,
        },
        views: {},
        freshness: {
          size: "chip",
        },
        actions: {
          labels: "words",
          counts: "shown",
        },
        questions: {},
      },
    },
    phone: {
      top: [
        {
          row: "bar",
          sticky: false,
          scroll: "wrap",
          class: ["mb-bar"],
          start: ["title"],
          middle: [],
          end: ["actions"],
        },
        {
          row: "tabs",
          sticky: false,
          scroll: "wrap",
          class: ["mb-bar"],
          start: ["tabs"],
          middle: [],
          end: [],
        },
        {
          row: "controls",
          sticky: false,
          scroll: "sideways",
          class: ["mb-bar"],
          start: ["filters", "views", "freshness"],
          middle: [],
          end: [],
        },
      ],
      body: {
        scroll: "block",
      },
      below: [],
      top_bar: ["actions.save"],
      parts: {
        title: {
          size: "heading",
          subtitle: "hint",
          crumb: "inline",
          facts: "inline",
        },
        tabs: {},
        filters: {
          order: "as_listed",
          name_when_stuck: false,
        },
        views: {},
        freshness: {
          size: "chip",
        },
        actions: {
          labels: "icons",
          counts: "hidden",
        },
        questions: {},
      },
    },
  },
};
