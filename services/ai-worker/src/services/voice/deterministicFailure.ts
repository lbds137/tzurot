/**
 * Returns true if the error explicitly self-classifies as deterministic-from-input
 * (`isTransient === false`). Used to gate retries and the 5-min negative cache:
 * deterministic failures don't benefit from caching because re-running with the
 * same input produces the same failure — the cache just adds 5-min delay before
 * the same error recurs.
 *
 * Errors without an `isTransient` field fall through to the "cache" default
 * (preserves old behavior for network blips, generic Error subclasses, etc.).
 */
export function isDeterministicFailure(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'isTransient' in error &&
    error.isTransient === false
  );
}
