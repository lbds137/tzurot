/**
 * Consistent Date Formatting Utilities
 *
 * Provides standardized date formatting across all services.
 * All dates are formatted in Eastern timezone (APP_SETTINGS.TIMEZONE).
 */

import { APP_SETTINGS } from '../constants/index.js';

/** Locale used for all date formatting. */
const LOCALE = 'en-US' as const;

/** Sentinel returned when an unparseable date value is provided. */
const INVALID = 'Invalid Date' as const;

/**
 * Parse a flexible timestamp input into a Date, returning null for invalid values.
 */
function parseTimestamp(input: Date | string | number): Date | null {
  const d = typeof input === 'object' ? input : new Date(input);
  return isNaN(d.getTime()) ? null : d;
}

/**
 * Normalize a `string | Date` field to an ISO 8601 string. Used at API
 * boundaries where the schema declares `z.union([z.string(), z.date()])`
 * because Express serializes Date → string on the wire but tests can
 * construct payloads with Date objects directly. Callers downstream of
 * this helper can rely on a `string` contract.
 *
 * Returns the input unchanged if already a string; converts via
 * `toISOString()` if a Date.
 */
export function normalizeDateTime(value: string | Date): string {
  return typeof value === 'string' ? value : value.toISOString();
}

/** Same as `normalizeDateTime` but passes through null/undefined unchanged. */
export function normalizeDateTimeNullable<T extends string | Date | null | undefined>(
  value: T
): T extends string | Date ? string : T {
  if (value === null || value === undefined) {
    return value as T extends string | Date ? string : T;
  }
  return normalizeDateTime(value) as T extends string | Date ? string : T;
}

/** Resolve an optional timezone to a concrete IANA string. */
function resolveTimezone(timezone?: string): string {
  return timezone ?? APP_SETTINGS.TIMEZONE;
}

/**
 * Format a time delta with proper singular/plural form
 */
function formatTimeUnit(value: number, unit: string): string {
  return value === 1 ? `1 ${unit} ago` : `${value} ${unit}s ago`;
}

/**
 * Format a date with full context: day of week, date, time, timezone
 *
 * Example: "Monday, January 27, 2025, 02:45 AM EST"
 *
 * Used for:
 * - Current date in the prompt
 * - Displaying when context was generated
 *
 * @param date - Date to format
 * @param timezone - Optional IANA timezone (e.g., 'America/New_York'). Defaults to APP_SETTINGS.TIMEZONE
 */
export function formatFullDateTime(date: Date | string | number, timezone?: string): string {
  const d = parseTimestamp(date);
  if (!d) {
    return INVALID;
  }

  const tz = resolveTimezone(timezone);

  return d.toLocaleString(LOCALE, {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: tz,
    timeZoneName: 'short',
  });
}

/**
 * Format a date as YYYY-MM-DD (compact date only, no time)
 *
 * Example: "2025-01-27"
 *
 * Used for:
 * - LTM memory timestamps (when full timestamp not needed)
 * - Log file names
 * - Date-based filtering
 *
 * @param date - Date to format
 * @param timezone - Optional IANA timezone (e.g., 'America/New_York'). Defaults to APP_SETTINGS.TIMEZONE
 */
export function formatDateOnly(date: Date | string | number, timezone?: string): string {
  const d = parseTimestamp(date);
  if (!d) {
    return INVALID;
  }

  const tz = resolveTimezone(timezone);

  // Format as YYYY-MM-DD
  const parts = d
    .toLocaleDateString(LOCALE, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      timeZone: tz,
    })
    .split('/');

  return `${parts[2]}-${parts[0]}-${parts[1]}`; // YYYY-MM-DD
}

/**
 * Format relative time for recent timestamps, absolute date for older ones
 *
 * Examples:
 * - "just now"
 * - "5m ago"
 * - "2h ago"
 * - "3d ago"
 * - "2025-01-20" (for messages older than 7 days)
 *
 * Used for:
 * - STM conversation history timestamps
 * - Activity logs
 *
 * @param timestamp - Timestamp to format
 * @param timezone - Optional IANA timezone for absolute date fallback. Defaults to APP_SETTINGS.TIMEZONE
 */
export function formatRelativeTime(timestamp: Date | string | number, timezone?: string): string {
  const date = parseTimestamp(timestamp);
  if (!date) {
    return '';
  }

  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffMins = Math.floor(diffMs / 60000);

  if (diffMins < 1) {
    return 'just now';
  }
  if (diffMins < 60) {
    return `${diffMins}m ago`;
  }

  const diffHours = Math.floor(diffMins / 60);
  if (diffHours < 24) {
    return `${diffHours}h ago`;
  }

  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 7) {
    return `${diffDays}d ago`;
  }

  // For older messages, show absolute date (YYYY-MM-DD)
  return formatDateOnly(date, timezone);
}

/**
 * Format a timestamp for memory display in prompts
 *
 * Example: "Mon, Jan 27, 2025"
 *
 * Used for:
 * - LTM memory timestamps in the prompt
 * - More compact than full format but still includes day of week
 *
 * @param timestamp - Timestamp to format
 * @param timezone - Optional IANA timezone (e.g., 'America/New_York'). Defaults to APP_SETTINGS.TIMEZONE
 */
export function formatMemoryTimestamp(
  timestamp: Date | string | number,
  timezone?: string
): string {
  const date = parseTimestamp(timestamp);
  if (!date) {
    return '';
  }

  const tz = resolveTimezone(timezone);

  return date.toLocaleDateString(LOCALE, {
    weekday: 'short',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    timeZone: tz,
  });
}

/**
 * Format a human-readable relative time delta for LTM memories
 *
 * Unlike formatRelativeTime which is optimized for STM (short-term memory)
 * and falls back to absolute dates after 7 days, this function always returns
 * a relative description suitable for making temporal distance visceral to LLMs.
 *
 * Examples:
 * - "just now"
 * - "5 minutes ago"
 * - "2 hours ago"
 * - "yesterday"
 * - "3 days ago"
 * - "1 week ago"
 * - "2 weeks ago"
 * - "1 month ago"
 * - "3 months ago"
 * - "1 year ago"
 * - "2 years ago"
 *
 * Used for:
 * - LTM memory entries (helps LLM understand temporal distance)
 * - Referenced message timestamps
 *
 * @param timestamp - Timestamp to calculate delta from
 * @returns Human-readable relative time string
 */
export function formatRelativeTimeDelta(timestamp: Date | string | number): string {
  const date = parseTimestamp(timestamp);
  if (!date) {
    return '';
  }

  const now = new Date();
  const diffMs = now.getTime() - date.getTime();

  // Handle future dates
  if (diffMs < 0) {
    return 'in the future';
  }

  const diffSeconds = Math.floor(diffMs / 1000);
  const diffMinutes = Math.floor(diffSeconds / 60);
  const diffHours = Math.floor(diffMinutes / 60);
  const diffDays = Math.floor(diffHours / 24);
  const diffWeeks = Math.floor(diffDays / 7);
  // Note: Using fixed 30/365 day approximations is intentional for LLM context.
  // Exact month/year calculations aren't needed - "about 2 months ago" is sufficient
  // for making temporal distance visceral to the LLM. ±3-4 day variance is acceptable.
  const diffMonths = Math.floor(diffDays / 30);
  const diffYears = Math.floor(diffDays / 365);

  // Within a minute
  if (diffMinutes < 1) {
    return 'just now';
  }

  // Within an hour
  if (diffMinutes < 60) {
    return formatTimeUnit(diffMinutes, 'minute');
  }

  // Within a day
  if (diffHours < 24) {
    return formatTimeUnit(diffHours, 'hour');
  }

  // Yesterday (special case)
  if (diffDays === 1) {
    return 'yesterday';
  }

  // Within a week
  if (diffDays < 7) {
    return `${diffDays} days ago`;
  }

  // Within a month (use weeks)
  if (diffWeeks < 4) {
    return formatTimeUnit(diffWeeks, 'week');
  }

  // Within a year (use months)
  if (diffMonths < 12) {
    return formatTimeUnit(diffMonths, 'month');
  }

  // Years
  return formatTimeUnit(diffYears, 'year');
}

/**
 * Format a timestamp ABSOLUTELY for frozen prompt content (chat_log,
 * replayed stored references, forwarded history quotes).
 *
 * Format: "YYYY-MM-DD (Day) HH:MM" — always, with no relative suffix and no
 * age-dependent branching. Both of {@link formatPromptTimestamp}'s dynamic
 * parts re-render differently as time passes ("2h ago" → "3h ago"; the time
 * component drops at the 7-day boundary), which mutates FROZEN history bytes
 * between requests and silently breaks the provider prompt-cache prefix at
 * the oldest drifted message. Frozen prompt content must serialize identically
 * on every render; volatile-tier content (memory archive, live references)
 * keeps the relative form — it re-renders per request anyway and recency
 * phrasing is genuinely useful there.
 *
 * @param timestamp - Timestamp to format
 * @param timezone - Optional IANA timezone. Defaults to APP_SETTINGS.TIMEZONE
 * @returns Absolute timestamp string, or empty string for invalid date
 */
export function formatAbsoluteTimestamp(
  timestamp: Date | string | number,
  timezone?: string
): string {
  const date = parseTimestamp(timestamp);
  if (!date) {
    return '';
  }

  const tz = resolveTimezone(timezone);
  const dayOfWeek = date.toLocaleDateString(LOCALE, { weekday: 'short', timeZone: tz });
  const datePart = formatDateOnly(date, tz);
  const time = date.toLocaleTimeString(LOCALE, {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: tz,
  });
  return `${datePart} (${dayOfWeek}) ${time}`;
}

/**
 * Format a timestamp for prompt display with unified format
 *
 * Format: "YYYY-MM-DD (Day) HH:MM • relative"
 * Example: "2025-12-02 (Tue) 21:12 • 2h ago"
 *
 * For older timestamps (>7 days), omits time:
 * Example: "2025-11-15 (Fri) • 2 months ago"
 *
 * Used for VOLATILE-tier prompt content that re-renders per request:
 * - Live referenced message timestamps (`<contextual_references>`)
 * - Memory timestamps in memory_archive
 * (chat_log, replayed stored references, and forwarded history quotes use
 * {@link formatAbsoluteTimestamp} — frozen prompt content must not carry
 * time-drifting text.)
 *
 * @param timestamp - Timestamp to format
 * @param timezone - Optional IANA timezone. Defaults to APP_SETTINGS.TIMEZONE
 * @returns Unified timestamp string, or empty string for invalid date
 */
export function formatPromptTimestamp(
  timestamp: Date | string | number,
  timezone?: string
): string {
  const date = parseTimestamp(timestamp);
  if (!date) {
    return '';
  }

  const tz = resolveTimezone(timezone);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));

  // Get day of week abbreviation
  const dayOfWeek = date.toLocaleDateString(LOCALE, {
    weekday: 'short',
    timeZone: tz,
  });

  // Get date in YYYY-MM-DD format
  const datePart = formatDateOnly(date, tz);

  // Get relative time
  const relative = formatRelativeTimeDelta(timestamp);

  // For recent messages (< 7 days), include time
  if (diffDays < 7) {
    const time = date.toLocaleTimeString(LOCALE, {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: tz,
    });
    return `${datePart} (${dayOfWeek}) ${time} • ${relative}`;
  }

  // For older messages, omit time (less relevant)
  return `${datePart} (${dayOfWeek}) • ${relative}`;
}

/**
 * Format a date for compact list display (short month, short year)
 *
 * Example: "Jan 15, '25"
 *
 * Used for:
 * - Discord embed footers
 * - Browse list entries
 * - Any context needing a compact human-readable date
 *
 * @param date - Date to format
 * @param timezone - Optional IANA timezone. Defaults to APP_SETTINGS.TIMEZONE
 */
export function formatDateShort(date: Date | string | number, timezone?: string): string {
  const d = parseTimestamp(date);
  if (!d) {
    return INVALID;
  }

  const tz = resolveTimezone(timezone);
  const parts = new Intl.DateTimeFormat(LOCALE, {
    month: 'short',
    day: 'numeric',
    year: '2-digit',
    timeZone: tz,
  }).formatToParts(d);
  const get = (type: string): string => parts.find(p => p.type === type)?.value ?? '';
  return `${get('month')} ${get('day')}, '${get('year')}`;
}

/**
 * Format a date with month, day, year, and time (no weekday, no timezone label)
 *
 * Example: "Jan 15, 2025, 3:45 PM"
 *
 * Used for:
 * - Memory detail views
 * - History stats display
 *
 * @param date - Date to format
 * @param timezone - Optional IANA timezone. Defaults to APP_SETTINGS.TIMEZONE
 */
export function formatDateTimeCompact(date: Date | string | number, timezone?: string): string {
  const d = parseTimestamp(date);
  if (!d) {
    return INVALID;
  }

  const tz = resolveTimezone(timezone);
  return d.toLocaleString(LOCALE, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZone: tz,
  });
}

/**
 * Discord dynamic timestamp (design-system spec §2.5): `<t:unix:R>` renders
 * "3 days ago" (recency/activity), `<t:unix:D>` a long date (creation dates),
 * `<t:unix:f>` a full date + short time ("January 15, 2026 3:45 PM") — used
 * wherever a row's date AND time are both wanted.
 * The only timezone-correct, self-updating form — Discord renders it in each
 * viewer's own timezone, so no `timezone` parameter exists here by design.
 * Static formatters above remain for file exports (attachments render no
 * markup) and non-Discord surfaces.
 */
export function formatDiscordTimestamp(
  date: Date | string | number,
  style: 'R' | 'D' | 'f'
): string {
  const d = parseTimestamp(date);
  if (!d) {
    return INVALID;
  }
  return `<t:${Math.floor(d.getTime() / 1000)}:${style}>`;
}
