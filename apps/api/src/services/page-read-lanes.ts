/**
 * Queries of one page read in flight at once. Fixed, not the api's anfra query
 * slots: those grow with the host to serve several readers, and one page sent
 * 15 queries to anfra at once ran slower than 3 (measured cold, paired). Its
 * own module, so the answer warm-up can count it without loading page-read.
 */
export const PAGE_READ_LANES = 3;
