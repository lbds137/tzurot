/**
 * Release-notes formatting primitives
 *
 * Pure functions: parse Conventional-Commit PR titles, group by section,
 * render as markdown matching the release-notes format in
 * `/tzurot-git-workflow` § 2. Write Release Notes.
 *
 * Kept deliberately side-effect-free so the tests can cover every branch
 * without shelling out to git or gh.
 */

import { RELEASE_LEVEL_SECTIONS } from '@tzurot/common-types/constants/releaseNotes';

export interface MergedPr {
  number: number;
  title: string;
  mergedAt: string;
  /**
   * Changed file paths, relative to repo root. Populated by
   * `listMergedPrsSince` via `gh pr list --json ...,files`; consumed by
   * `release:range` for runtime/non-runtime classification. Optional so
   * existing `MergedPr` fixtures (draft-notes, verify-notes) that don't
   * need the field stay valid.
   */
  files?: string[];
}

export interface ConventionalParts {
  type: string;
  scope: string | null;
  breaking: boolean;
  description: string;
}

/**
 * Conventional-Commit types recognized by commitlint in this repo.
 * Additional prefixes (e.g., a typo or non-standard type) produce a
 * `null` parse and the PR falls into the "Unparseable" bucket.
 */
// The `\S` after `\s*` anchors the description capture to a non-whitespace
// character, preventing ambiguous backtracking between the two overlapping
// quantifiers (flagged by regexp/no-super-linear-backtracking).
const CONVENTIONAL_RE =
  /^(feat|fix|chore|refactor|test|docs|perf|ci|build|revert|style)(\(([^)]+)\))?(!)?:\s*(\S.*)$/;

/**
 * Map each Conventional-Commit type to the release-notes section header.
 * Breaking changes (`!` suffix on the type) override this and route to
 * the Breaking Changes section regardless of type.
 */
const SECTION_MAP: Record<string, string> = {
  feat: RELEASE_LEVEL_SECTIONS.minor,
  fix: 'Bug Fixes',
  refactor: 'Improvements',
  perf: 'Improvements',
  chore: 'Chores',
  test: 'Tests',
  docs: 'Chores', // docs rarely warrant a user-facing note; bucket with chores
  ci: 'Chores',
  build: 'Chores',
  revert: 'Chores',
  style: 'Chores',
};

/**
 * Order of sections in the rendered output. Breaking Changes always
 * comes first per the format rule in `/tzurot-git-workflow` § 2.
 *
 * The two level-bearing names come from the shared constant: the runtime
 * broadcast classifier greps release bodies for these exact headers, so a
 * local rename here would silently break level derivation there.
 */
export const SECTION_ORDER = [
  RELEASE_LEVEL_SECTIONS.major,
  RELEASE_LEVEL_SECTIONS.minor,
  'Bug Fixes',
  'Improvements',
  'Chores',
  'Tests',
] as const;

/**
 * Shared explanation of the `Breaking Changes` user-facing-only rule and its
 * `--broadcast-all` consequence, reused across draft-notes, verify-notes, and
 * publish warning/error messages.
 */
export const BREAKING_CHANGES_RULE_TEXT =
  `${RELEASE_LEVEL_SECTIONS.major} is for USER-FACING breaks only ` +
  `(a command removed or renamed, a behaviour users relied on changed) — ` +
  `move internal breaks (schema renames, destructive migrations, deploy ordering) ` +
  `under "Database Migrations" or deploy notes; leaving it non-empty classifies the ` +
  `release as major, DMs every default-level user, and requires --broadcast-all on release:publish.`;

/**
 * Prefix of the inline HTML warning emitted under `### Breaking Changes` in
 * drafted notes. Matched instead of the exact full string so partial edits or
 * line-wraps of the draft comment are still refused before publishing.
 */
export const BREAKING_CHANGES_DRAFT_COMMENT_PREFIX = `<!-- WARNING: ${RELEASE_LEVEL_SECTIONS.major}`;

/**
 * Inline HTML warning emitted under `### Breaking Changes` in drafted notes so
 * the user-facing-only rule and `--broadcast-all` requirement surface before
 * `release:publish`.
 */
export const BREAKING_CHANGES_DRAFT_COMMENT =
  `<!-- WARNING: ${BREAKING_CHANGES_RULE_TEXT} ` +
  `Delete this comment (and the empty heading if nothing remains) before publishing. -->`;

/**
 * Regexes matching the opening prefix and closing tail of the inline HTML
 * warning emitted under `### Breaking Changes`. Tolerates whitespace/line-wraps
 * inside the prefix and catches partial deletions that leave the closing tail
 * behind.
 */
const MAJOR_SECTION_PATTERN = RELEASE_LEVEL_SECTIONS.major
  .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  .replace(/\s+/g, '\\s+');
const DRAFT_COMMENT_PREFIX_RE = new RegExp(`<!--\\s*WARNING:\\s*${MAJOR_SECTION_PATTERN}\\b`);
const DRAFT_COMMENT_TAIL_RE = /before\s+publishing\.\s*-->/;

/**
 * Return whether `notes` still contains the draft `Breaking Changes` HTML
 * warning comment prefix (allowing line wraps/whitespace) or its closing tail
 * (catches exact, partially edited, or line-wrapped copies).
 */
export function hasBreakingChangesDraftComment(notes: string): boolean {
  return DRAFT_COMMENT_PREFIX_RE.test(notes) || DRAFT_COMMENT_TAIL_RE.test(notes);
}

/** H3 category heading in Conventional-Changelog release notes. */
const H3_HEADING_RE = /^###[ \t]+(\S.*)$/;
/** The compare-link trailer line, excluded from every section by the classifier. */
const TRAILER_RE = /^\*\*full changelog\*\*:/i;

/**
 * Return whether `notes` contains a non-empty H3 `Breaking Changes` section
 * (trimmed, case-insensitive match on `RELEASE_LEVEL_SECTIONS.major`, ignoring
 * blank lines and the `**Full Changelog**:` trailer).
 *
 * Counts any non-blank, non-trailer line (including HTML comments) to mirror
 * `parseReleaseSections`/`hasSection` in
 * `services/api-gateway/src/services/releaseNotes.ts` (keep in sync until
 * TASK-1524 shares one parser), while `assertNotesFinalized` in `publish.ts`
 * unconditionally refuses `BREAKING_CHANGES_DRAFT_COMMENT` even with
 * `--broadcast-all`.
 */
export function hasNonEmptyMajorSection(notes: string): boolean {
  const majorHeading = RELEASE_LEVEL_SECTIONS.major.toLowerCase();
  let inMajorSection = false;

  for (const line of notes.split(/\r?\n/)) {
    if (TRAILER_RE.test(line.trim())) {
      continue;
    }
    const heading = H3_HEADING_RE.exec(line);
    if (heading !== null) {
      inMajorSection = heading[1].trim().toLowerCase() === majorHeading;
      continue;
    }
    if (inMajorSection && line.trim() !== '') {
      return true;
    }
  }

  return false;
}

export function parseConventional(title: string): ConventionalParts | null {
  const match = CONVENTIONAL_RE.exec(title);
  if (match === null) {
    return null;
  }
  return {
    type: match[1],
    scope: match[3] ?? null,
    breaking: match[4] === '!',
    description: match[5].trim(),
  };
}

/**
 * Format a single line item in the canonical `- **scope:** description (#N)`
 * shape. When the PR has no scope, use `misc` as a fallback so the
 * human editor can rename to something meaningful before shipping.
 */
export function formatLineItem(pr: MergedPr, parts: ConventionalParts): string {
  const scope = parts.scope ?? 'misc';
  return `- **${scope}:** ${parts.description} (#${pr.number})`;
}

export interface GroupedSections {
  /** Section-name → line items. Keys are a subset of SECTION_ORDER. */
  sections: Map<string, string[]>;
  /** PRs whose title didn't parse as Conventional Commit. */
  unparseable: MergedPr[];
}

/**
 * Group a list of merged PRs into release-notes sections. PRs must be
 * pre-sorted in the order they should appear in each section (typically
 * chronological by merge time).
 */
export function groupBySections(prs: MergedPr[]): GroupedSections {
  const sections = new Map<string, string[]>();
  const unparseable: MergedPr[] = [];

  for (const pr of prs) {
    const parts = parseConventional(pr.title);
    if (parts === null) {
      unparseable.push(pr);
      continue;
    }
    const sectionName = parts.breaking
      ? RELEASE_LEVEL_SECTIONS.major
      : (SECTION_MAP[parts.type] ?? 'Chores');
    const line = formatLineItem(pr, parts);
    const existing = sections.get(sectionName);
    if (existing === undefined) {
      sections.set(sectionName, [line]);
    } else {
      existing.push(line);
    }
  }

  return { sections, unparseable };
}

/** Default repo URL for the "Full Changelog" trailer. Overridable via RenderOptions.repoUrl. */
export const DEFAULT_REPO_URL = 'https://github.com/lbds137/tzurot';

export interface RenderOptions {
  /** The previous release tag (e.g., `v3.0.0-beta.103`). */
  fromTag: string;
  /** ISO timestamp of `fromTag` (used in the banner comment). */
  fromTimestamp: string;
  /**
   * GitHub repo URL for the "Full Changelog" trailer (without trailing slash).
   * Defaults to `DEFAULT_REPO_URL`. Override for forks or if the tool is
   * lifted into another project.
   */
  repoUrl?: string;
}

/**
 * Render a complete draft-notes markdown document from grouped sections.
 * Includes a warning banner telling the human to review and rewrite
 * before shipping — reduces the risk of rubber-stamping.
 */
export function renderMarkdown(grouped: GroupedSections, options: RenderOptions): string {
  const lines: string[] = [];

  lines.push(
    `<!-- Draft release notes from merged PRs since ${options.fromTag} (${options.fromTimestamp}). -->`
  );
  lines.push(
    '<!-- WARNING: review each line before shipping — consolidate related items, rewrite for user-impact framing, NOT just copy-paste. -->'
  );
  lines.push('');

  for (const section of SECTION_ORDER) {
    const items = grouped.sections.get(section);
    if (items === undefined || items.length === 0) {
      continue;
    }
    lines.push(`### ${section}`);
    lines.push('');
    if (section === RELEASE_LEVEL_SECTIONS.major) {
      lines.push(BREAKING_CHANGES_DRAFT_COMMENT);
      lines.push('');
    }
    for (const item of items) {
      lines.push(item);
    }
    lines.push('');
  }

  if (grouped.unparseable.length > 0) {
    lines.push('### Unparseable (title did not match Conventional Commits — manual review)');
    lines.push('');
    for (const pr of grouped.unparseable) {
      lines.push(`- ${pr.title} (#${pr.number})`);
    }
    lines.push('');
  }

  // Placeholder compare URL — the human replaces `HEAD` with the new
  // release tag before publishing the GitHub Release.
  const repoUrl = options.repoUrl ?? DEFAULT_REPO_URL;
  lines.push(`**Full Changelog**: ${repoUrl}/compare/${options.fromTag}...HEAD`);

  return lines.join('\n');
}
