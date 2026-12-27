// What each film in public/films/ shows, in words: for a reader who can't play
// it, a screen reader and an agent that reads the page. The films themselves
// are drawn by scripts/films/films.py; its shots and these steps say the same.
// The still before play is a drawing with the film's figures (stills.py).
export interface FilmText {
  /** What it is, in one sentence. */
  about: string;
  /** What happens, step by step. */
  steps: string[];
  /** Where it was taken, when, and what was left out. */
  note: string;
  /** The day it was made, as in 2026-12-27. */
  made: string;
  seconds: number;
}

export const FILMS = {
  "check-a-number": {
    about:
      "An agent answers a question about net sales, the report shows the same number, and a click on it opens the definition both use.",
    steps: [
      "Someone asks Claude Code: What were our net sales last month, by channel? It finds the metric, reads its definition and answers €442,643 for November 2026.",
      "The Management overview report shows net sales of €442,643.11 for the same month.",
      "A click on that number opens the metric's definition: what customers paid for items after sale prices, discounts and refunds.",
      "The definition also says what is left out, such as gift cards and VAT, and how the number is computed. The report and the agent both use it.",
    ],
    note: "Taken from the live demo and its sample shop on 27 December 2026. The answer is Claude Code's own, shortened. Its waiting time and two queries it had to correct are cut. The terminal window and the pointer are drawn.",
    made: "2026-12-27",
    seconds: 31,
  },
  "why-it-moved": {
    about:
      "A report shows that net sales rose 56% in a month, what moved them, and which channels and countries it came from.",
    steps: [
      "The Management overview report shows net sales of €442.6k for November 2026, up 56.4% on October.",
      "A chart on the same page starts at October's €283,072. More orders added €199,054. A lower average order value took off €28,195 and refunds €11,288, which leaves €442,643.",
      "The table below shows that all eight channels grew, from 22.3% for referral to 165.8% for affiliate.",
      "A click on Country shows the same for Denmark, Sweden, Germany and the Netherlands.",
    ],
    note: "Taken from the live demo and its sample shop on 27 December 2026. The pointer is drawn.",
    made: "2026-12-27",
    seconds: 27,
  },
  "order-in-an-app": {
    about:
      "Someone orders stock in an app: they pick a product, see what will be sent before it goes, and find the order on the list.",
    steps: [
      "The Orders app in the live demo lists four open purchase orders. One is four days late.",
      "A new order to the supplier Nordic Knit: 40 units of one product, 6,000 DKK.",
      "Before anything goes out, a panel shows the supplier, the products, the date and the amount. It says that the order is sent with your access and is logged.",
      "After a click on Confirm the order is marked as sent, and it stands on the list with the others.",
    ],
    note: "Taken from the live demo on 27 December 2026. The supplier is pretend and nothing real was ordered. The pointer is drawn.",
    made: "2026-12-27",
    seconds: 27,
  },
  "caught-by-a-check": {
    about:
      "An agent adds a metric, a check refuses its name because it doesn't say whether VAT is included, and the agent fixes it.",
    steps: [
      "Someone asks Claude Code to add a metric called net_sales_per_customer: net sales divided by the customers who ordered.",
      "The check refuses it: a money metric's name must end in _excl_vat or _incl_vat.",
      "The agent renames it to average_net_sales_per_customer_excl_vat and runs the check again. It passes.",
    ],
    note: "A real run in a project with the e-commerce template on 27 December 2026, shortened. The agent was asked to run this one check of the many a project has. The check also asked for a missing tag, which is left out here. The terminal window is drawn.",
    made: "2026-12-27",
    seconds: 23,
  },
} satisfies Record<string, FilmText>;

export type FilmName = keyof typeof FILMS;
