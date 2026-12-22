/**
 * Escape LIKE / ILIKE wildcards (`\`, `%`, `_`) so a user query matches those characters literally.
 */
export function escapeLikeWildcards(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}
