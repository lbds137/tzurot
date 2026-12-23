/**
 * Orphan avatar sweep: remove cached avatar files whose character no longer
 * exists in the database.
 *
 * A wrong removal of a file in the avatar layout costs a re-fetch from the
 * database. A PNG outside that layout could not be fetched again, so it is kept,
 * as is every other doubtful case.
 */

import { basename, dirname, resolve } from 'path';
import { DB_POOL_DEFAULTS } from '@tzurot/common-types/services/poolConfig';
import { createPrismaClient } from '@tzurot/common-types/services/prisma';
import { createLogger } from '@tzurot/common-types/utils/logger';
import {
  extractSlugFromFilename,
  getAvatarSubdir,
  isValidSlug,
  globToArray,
  tryDeleteAvatarFile,
  AVATAR_ROOT,
} from '../utils/avatarPaths.js';

const logger = createLogger('avatar-orphan-sweep');

/** Most files one sweep examines; files past it are left in place */
const FILE_LIMIT = 100_000;

/**
 * Bound on the slug read. A result that fills it may be incomplete, and a slug
 * missing from the set would mark a live character's file as an orphan, so a
 * full result removes nothing.
 */
const SLUG_LIMIT = 100_000;

/** Every existing slug, or null when the set cannot be trusted to be complete */
async function readExistingSlugs(): Promise<Set<string> | null> {
  const { prisma, dispose } = createPrismaClient({ max: DB_POOL_DEFAULTS.TRANSIENT_MAX });

  try {
    // No filter: a character without avatar data still exists
    const rows = await prisma.personality.findMany({
      select: { slug: true },
      take: SLUG_LIMIT,
    });

    if (rows.length === 0 || rows.length >= SLUG_LIMIT) {
      logger.warn({ rows: rows.length }, 'Slug read empty or truncated, removing nothing');
      return null;
    }
    return new Set(rows.map(row => row.slug));
  } finally {
    await dispose();
  }
}

/**
 * True when no reading of the filename is an existing slug. A legacy file of a
 * slug ending in `-<13 digits>` parses as a shorter, versioned slug, so the
 * whole name minus `.png` is checked as well. A file outside its slug's letter
 * folder (see getAvatarSubdir) is never an orphan: no avatar write puts it there.
 */
function isOrphan(filePath: string, slugs: Set<string>): boolean {
  const filename = basename(filePath);
  const parsed = extractSlugFromFilename(filename);
  if (parsed === null || !isValidSlug(parsed)) {
    return false;
  }
  if (basename(dirname(filePath)) !== getAvatarSubdir(parsed)) {
    return false;
  }
  return !slugs.has(parsed) && !slugs.has(basename(filename, '.png'));
}

/**
 * Remove avatar files that belong to no existing character. Never throws: a
 * cleanup problem must not stop the gateway from booting.
 */
export async function removeOrphanAvatars(): Promise<void> {
  try {
    // List BEFORE reading slugs: a character created after the listing has no
    // file in it, so it cannot lose one to an older slug set.
    const files = await globToArray(resolve(AVATAR_ROOT, '*', '*.png'), FILE_LIMIT);
    if (files.length === 0) {
      return;
    }

    const slugs = await readExistingSlugs();
    if (slugs === null) {
      return;
    }

    const orphans = files.filter(filePath => isOrphan(filePath, slugs));
    let removed = 0;
    for (const filePath of orphans) {
      if (await tryDeleteAvatarFile(filePath, 'Orphan avatar sweep')) {
        removed++;
        logger.debug({ filename: basename(filePath) }, 'Removed orphan avatar');
      }
    }

    logger.info(
      { files: files.length, orphans: orphans.length, removed },
      'Orphan avatar sweep complete'
    );
  } catch (error) {
    logger.warn({ err: error }, 'Orphan avatar sweep failed');
  }
}
