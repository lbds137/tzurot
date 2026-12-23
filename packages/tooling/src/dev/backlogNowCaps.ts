/**
 * `planning/now.md` section cap checks
 *
 * Parses `(max N)` markers from `### ` headings in `planning/now.md` (e.g.
 * Current Focus ≤ 3, Quick Wins ≤ 5, Untriaged ≤ 10) and counts top-level
 * list items under each capped section so `backlogLint` can gate on caps.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PLANNING_DIR } from './boardPaths.js';

/** One capped `### ` section parsed from `planning/now.md`. */
export interface SectionCap {
  /** Section heading text, e.g. '🎯 Current Focus (max 3)' */
  section: string;
  /** The declared cap parsed from `(max N)` */
  cap: number;
  /** Count of direct list items in the section */
  count: number;
}

const SECTION_CAP_PATTERN = /\(max\s+(\d+)\)/;

/**
 * Parse `now.md`: for each `### ...(max N)` heading, count direct list items
 * (top-level `- ` or `N. ` lines) until the next `###`. Sections without a
 * `(max N)` marker are ignored.
 */
export function parseSectionCaps(nowMd: string): SectionCap[] {
  const caps: SectionCap[] = [];
  let current: SectionCap | null = null;

  for (const line of nowMd.split('\n')) {
    if (line.startsWith('### ')) {
      if (current !== null) {
        caps.push(current);
      }
      const capMatch = SECTION_CAP_PATTERN.exec(line);
      current =
        capMatch !== null
          ? { section: line.replace(/^###\s+/, '').trim(), cap: Number(capMatch[1]), count: 0 }
          : null;
      continue;
    }
    // Count only top-level (non-indented) list items.
    if (current !== null && /^(?:-|\d+\.)\s/.test(line)) {
      current.count += 1;
    }
  }
  if (current !== null) {
    caps.push(current);
  }
  return caps;
}

/** Structural problems from `planning/now.md` section caps. */
export function checkNowCaps(rootDir: string): string[] {
  const nowPath = join(rootDir, PLANNING_DIR, 'now.md');
  if (!existsSync(nowPath)) {
    return [`${PLANNING_DIR}/now.md not found`];
  }
  return parseSectionCaps(readFileSync(nowPath, 'utf-8'))
    .filter(cap => cap.count > cap.cap)
    .map(cap => `now.md: "${cap.section}" has ${cap.count} items (cap ${cap.cap})`);
}
