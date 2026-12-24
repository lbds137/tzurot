/**
 * pgvector search constants.
 */

/** Session settings applied to every vector-distance (`<=>`) query. */
export const PGVECTOR_SEARCH = {
  /**
   * `ivfflat.probes` for vector queries: the GUC's maximum (pgvector's range is
   * 1..32768), which is >= the `lists` of every IVFFlat index, so any IVFFlat
   * scan visits every list and returns the exact nearest neighbours within the
   * query's WHERE filters. At the default of 1 the scan read one list and then
   * post-filtered by persona/personality, missing most true neighbours.
   */
  IVFFLAT_PROBES: 32768,
  /**
   * Interactive-transaction timeout for a search batch, in ms. Prisma's default
   * is 5 s; prod searches that hit it took 5.0 to 10.6 s, and Prisma then refused
   * to COMMIT after the rows had been read, discarding them.
   */
  TRANSACTION_TIMEOUT_MS: 15_000,
  /** Attempts per search. A second read usually finds more of the pages cached. */
  MAX_ATTEMPTS: 2,
  /** Log a successful search at info level when it takes at least this long, in ms. */
  SLOW_SEARCH_MS: 1_000,
} as const;
