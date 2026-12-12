// How one page read spreads its queries. Its own module, so the answer
// warm-up can count them without loading page-read.

import { ANFRA_PROCESSES } from "../semantic/anfra-process-count.js";

/**
 * How many of one read's queries anfra works on at once, top of the page
 * first: three, or one for each anfra process where there are more. Not
 * ANFRA_QUERIES_IN_FLIGHT + 1: that cap is shared by every reader. anfra
 * 0.25 compiles one query at a time in each process, so one read sending
 * more than three to a single anfra made a wide page slower (its compile
 * thread thrashed), while each added process compiles one more at once
 * (cold Profit, 1 to 4 processes on the same CPUs: 3.05 to 1.93 s).
 */
export const PAGE_READ_ANFRA_LANES = Math.max(3, ANFRA_PROCESSES);

/**
 * How many of a read's queries start before the first one settles, so the top
 * of the page arrives as soon as it did with fewer lanes (measured paired:
 * eight lanes from the start cut the whole read but delayed the first block).
 */
export const PAGE_READ_HEAD_START = 3;

/**
 * How many queries a read that stores any answer runs at once. A stored
 * answer holds a result connection until it finishes, so this stays below
 * QUERY_RESULT_CONNECTIONS whatever the gate is. One more may still be
 * publishing in the background after its answer was sent: the receipt
 * admission allows one per owner (query-publication.ts), and only while two
 * result connections stay free (query-results-store.ts).
 */
export const PAGE_READ_STORING_LANES = 3;

/**
 * How many of a person's planned queries run at once when the read stores
 * none of its answers. Most of a warm query's time is its own checks (Cerbos,
 * masking, the runs in force, the audit), which need not wait for anfra;
 * anfra itself works on at most PAGE_READ_ANFRA_LANES of them, through the
 * read's gate, so there are never fewer lanes than that gate.
 */
export const PAGE_READ_LANES = Math.max(8, PAGE_READ_ANFRA_LANES);
