/**
 * Shared normalization and salted-hashing helpers for account-erasure fact
 * matching and post-deletion extraction suppression.
 *
 * Account deletion sweeps `user:<name>` tags across every character and
 * `person:<name>` tags on characters the deleted user talked to. To keep late
 * extraction of other users' pre-deletion episodes from re-creating those
 * facts without storing an account ID, deletion writes temporary 90-day salted,
 * pseudonymous SHA-256 name hashes (recoverable by testing a guessed name
 * against the row's salt) using these exact rules.
 */

import { createHash, randomBytes } from 'node:crypto';

/** Entity tag prefixes matched by account erasure and extraction suppression. */
export type SuppressionEntityTagKind = 'user' | 'person';

export interface ParsedSuppressionEntityTag {
  kind: SuppressionEntityTagKind;
  /** Lowercased tag value after the prefix colon. */
  name: string;
}

/**
 * Lowercased, deduplicated, non-empty name vocabulary for an account:
 * username, persona names, and persona preferred names.
 *
 * Uses `.toLowerCase()` to match SQL `lower(...)` in AccountDeletionService;
 * note that JS `.toLowerCase()` and Postgres `lower()` can disagree on a few
 * non-ASCII/locale edge cases (e.g., Turkish dotted/dotless `I`, ligatures).
 */
export function buildNormalizedAccountNames(
  username: string,
  personas: readonly { name: string; preferredName: string | null }[]
): string[] {
  const names = new Set<string>();
  const add = (value: string | null): void => {
    if (value !== null && value !== '') {
      names.add(value.toLowerCase());
    }
  };
  add(username);
  for (const persona of personas) {
    add(persona.name);
    add(persona.preferredName);
  }
  return [...names];
}

/**
 * Parse a `user:<name>` or `person:<name>` tag for erasure/suppression checks.
 * Returns null for bare prefixes, empty values, and every other prefix.
 */
export function parseSuppressionEntityTag(tag: string): ParsedSuppressionEntityTag | null {
  const lower = tag.toLowerCase();
  if (lower.startsWith('user:') && lower.length > 5) {
    return { kind: 'user', name: lower.slice(5) };
  }
  if (lower.startsWith('person:') && lower.length > 7) {
    return { kind: 'person', name: lower.slice(7) };
  }
  return null;
}

/** Generate a fresh 128-bit random hex salt for one erasure record. */
export function generateErasedNameSalt(): string {
  return randomBytes(16).toString('hex');
}

/** Hash a normalized account name with a per-erasure salt (`sha256(salt + ":" + lower(name))`). */
export function hashErasedEntityName(salt: string, name: string): string {
  return createHash('sha256').update(`${salt}:${name.toLowerCase()}`).digest('hex');
}
