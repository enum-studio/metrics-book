// How one page read spreads its queries. Its own module, so the answer
// warm-up can count them without loading page-read.

/**
 * How many of one read's queries anfra works on at once, top of the page
 * first: the read's gate. Fixed, not ANFRA_QUERIES_IN_FLIGHT + 1: that cap is
 * shared by every reader and grows with the host, and one read sending more
 * than three at once to a single anfra process made a wide page slower
 * (anfra's compile thread thrashed).
 */
export const PAGE_READ_ANFRA_LANES = 3;

/**
 * How many of a read's queries start before the first one settles, so the top
 * of the page arrives as soon as it did with fewer lanes (measured paired:
 * eight lanes from the start cut the whole read but delayed the first block).
 */
export const PAGE_READ_HEAD_START = 3;

/**
 * How many queries a read that stores any answer runs at once. A stored
 * answer holds a result connection until it finishes, so this stays below
 * QUERY_RESULT_CONNECTIONS whatever the gate is.
 */
export const PAGE_READ_STORING_LANES = 3;

/**
 * How many of a person's planned queries run at once when the read stores
 * none of its answers. Most of a warm query's time is its own checks (Cerbos,
 * masking, the runs in force, the audit), which need not wait for anfra;
 * anfra itself works on at most PAGE_READ_ANFRA_LANES of them, through the
 * read's gate.
 */
export const PAGE_READ_LANES = 8;
