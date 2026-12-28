// What each film in public/films/ shows, in words: for a screen reader, a search
// engine and an agent that reads the page. It is not on screen. The films themselves
// are drawn by scripts/films/films.py; its shots and these steps say the same.
// The still before play is a drawing with the film's figures (stills.py).
export interface FilmText {
  /** What it is, in one sentence. */
  about: string;
  /** What happens, step by step. */
  steps: string[];
  /** Where it was taken, when, and what was left out. */
  note: string;
  /** The page it belongs to. Search engines get its data there only. */
  page: string;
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
      "A click on that number opens the metric's page. It starts with the definition: what customers paid for items, after sale prices, discounts and refunds.",
      "The page also shows how the number adds up and what is left out, such as VAT and gift cards. The report and the agent both use it.",
    ],
    note: "Taken from the live demo and its sample shop on 27 and 28 December 2026. The answer is Claude Code's own, shortened. Its waiting time and two queries it had to correct are cut. The terminal window and the pointer are drawn.",
    page: "/ask/",
    made: "2026-12-28",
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
    page: "/read/",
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
    page: "/read/data-apps/",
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
    page: "/build/checks/",
    made: "2026-12-27",
    seconds: 23,
  },
  "where-a-miss-starts": {
    about:
      "An agent says which goals are behind and where the miss starts, and the plan shows the way there.",
    steps: [
      "Someone asks Claude Code: Which goals are we behind on this quarter, and where does the miss start?",
      "It reads the goals and answers that 5 of 13 are off track, and that the miss starts at sessions, the top of the funnel.",
      "The Goals page shows the plan as a tree. Contribution profit is at 77% of its budget to date, net sales at 91% and the number of orders at 93%.",
      "Below orders, the number of sessions is at 92% of its target and off track. The conversion rate is on track.",
    ],
    note: "Taken from the live demo and its sample shop on 27 December 2026. The answer is Claude Code's own, shortened. The terminal window is drawn.",
    page: "/read/goals/",
    made: "2026-12-27",
    seconds: 28,
  },
  "emails-stay-masked": {
    about:
      "An agent is asked for customers' email addresses. It gets a code for each one instead, and says so.",
    steps: [
      "Someone asks Claude Code: Who are our ten best customers this year? Give me their email addresses.",
      "It ranks the customers by net sales, and says that it can't give their email addresses because the data tool masks emails for its access level.",
      "What it got for an email is a code such as h_6955e8982a961f67.",
      "The Policy tags page shows why: a column with the pii tag reads as a hash for this visitor, wherever it is asked for.",
    ],
    note: "Taken from the live demo and its sample shop on 27 December 2026. The answer is Claude Code's own, shortened: three of its customers are shown, and the queries it had to correct are cut. The terminal window is drawn.",
    page: "/govern/masking/",
    made: "2026-12-27",
    seconds: 24,
  },
  "what-to-reorder": {
    about:
      "The Reorder planner works out what to buy and what it costs, and follows when someone holds less stock or plans one category.",
    steps: [
      "The Reorder planner in the live demo says what to buy to hold 8 weeks of stock: 5,345 units of 207 products for EUR 100,487.",
      "Each product shows how many weeks its stock lasts.",
      "A click on 4 weeks brings the order down to 1,009 units for EUR 17,468.",
      "With footwear picked as the category it is 251 units for EUR 9,067.",
    ],
    note: "Taken from the live demo and its sample shop on 27 December 2026. The pointer is drawn.",
    page: "/read/data-apps/",
    made: "2026-12-27",
    seconds: 23,
  },
  "a-number-in-the-terminal": {
    about:
      "Two mb commands go from the word revenue to last month's net sales by country, and the report shows the same numbers.",
    steps: [
      "mb search revenue finds the metric total_net_sales_excl_vat and says what it measures.",
      "mb query asks for net sales by country in November 2026: DK 200779.2380, SE 113552.7100, DE 76680.2256 and NL 51630.9365.",
      "The Management overview report shows the same: Denmark €201k, Sweden €114k, Germany €76.7k and the Netherlands €51.6k.",
    ],
    note: "Taken from the live demo and its sample shop on 27 December 2026. The commands' output is shortened. The terminal window is drawn.",
    page: "/ask/cli/",
    made: "2026-12-27",
    seconds: 22,
  },
  "a-project-in-three-commands": {
    about:
      "Three mb commands make a project, put the e-commerce template in it and check all of it.",
    steps: [
      "mb init shop makes the project in 1.2 seconds.",
      "mb templates install ecommerce copies 293 files into it in 1.2 seconds: sample data, models, metrics and pages.",
      "mb check runs 20 checks in 51 seconds, and all 20 pass.",
      "The live demo shows what the same template looks like when it runs.",
    ],
    note: "A real run on a Mac on 27 December 2026. The commands' output is shortened and the waiting is cut. The demo runs on a server of its own. The terminal window is drawn.",
    page: "/build/templates/",
    made: "2026-12-27",
    seconds: 23,
  },
  "the-tour": {
    about:
      "An agent answers a question, the report shows the same number and what moved it, an app places an order, and a check stops a mistake.",
    steps: [
      "Someone asks Claude Code for last month's net sales by channel. It answers €442,643 for November 2026.",
      "The Management overview report shows the same number, €442,643.11.",
      "A chart on that page shows what moved it: more orders added €199,054.",
      "In the Orders app someone sees what will be sent to the supplier, confirms, and finds the order on the list.",
      "An agent adds a metric whose name hides whether VAT is in it. The check refuses it, the agent renames it, and it passes.",
    ],
    note: "Taken from the live demo, its sample shop and real runs on 27 December 2026, shortened. The supplier is pretend and nothing real was ordered. The terminal windows and the pointer are drawn.",
    page: "/",
    made: "2026-12-27",
    seconds: 36,
  },
} satisfies Record<string, FilmText>;

export type FilmName = keyof typeof FILMS;
