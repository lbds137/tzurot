/**
 * Card-store id-conflict checks for the backlog lint
 *
 * `checkArchiveIdConflicts` flags a task id answered by more than one file:
 * across the live task directory and a closed one, or twice within one closed
 * directory. `crossDirIdConflicts` flags an id answered across two directory
 * listings (the run uses it for the two closed directories against each
 * other). Extracted from `backlogLint.ts`, which consumes both.
 */

import { CARD_ARCHIVE_TASKS_DIR, CARD_TASKS_DIR } from './boardPaths.js';
import { fileIdToken } from './trackerTasks.js';

/**
 * Ids present in BOTH lists, one problem per colliding first-list file, every
 * path prefixed with the directory its file actually lives in. Shared by the
 * live-vs-closed passes (through `checkArchiveIdConflicts`) and the
 * archived-vs-completed pass, so the id-token matching (never full filenames —
 * a rename on either side cannot hide a collision) and the per-file path
 * prefixing exist once, here.
 *
 * `firstDir === CARD_TASKS_DIR` keeps the live-vs-closed phrasing pinned by
 * `checkArchiveIdConflicts`'s tests; any other first directory is a
 * closed-vs-closed pass, whose phrasing names the double-count instead.
 */
export function crossDirIdConflicts(
  firstFiles: string[],
  firstDir: string,
  secondFiles: string[],
  secondDir: string
): string[] {
  const byId = new Map<string, string[]>();
  for (const name of secondFiles) {
    const id = fileIdToken(name);
    byId.set(id, [...(byId.get(id) ?? []), name]);
  }
  return firstFiles
    .map(name => ({ name, hits: byId.get(fileIdToken(name)) }))
    .filter((hit): hit is { name: string; hits: string[] } => hit.hits !== undefined)
    .map(hit => {
      // Prefixed PER FILE, not once before the join: every path in this
      // message has to be copy-pasteable, and an id with two colliding copies
      // would otherwise print the second as a bare filename.
      const otherPaths = hit.hits.map(name => `${secondDir}/${name}`).join(', ');
      if (firstDir === CARD_TASKS_DIR) {
        return (
          `${fileIdToken(hit.name)} is BOTH live and archived: ${CARD_TASKS_DIR}/${hit.name} ` +
          `and ${otherPaths} — ` +
          'the live copy answers every ' +
          'open-pool query, and every id lookup is ambiguous. If the live copy is a leftover ' +
          'from an archive move, delete it; if it is genuinely new work that was handed a ' +
          'recycled id (e.g. filed in another clone), renumber it ' +
          '(file, `id:`, and `ordinal:`).'
        );
      }
      return (
        `${fileIdToken(hit.name)} appears in BOTH closed directories: ${firstDir}/${hit.name} ` +
        `and ${otherPaths} — both copies sit outside the open pool, but every id lookup is ` +
        'ambiguous and a query that unions the closed directories double-counts the id. ' +
        'Delete or renumber one copy (file, `id:`, and `ordinal:`).'
      );
    });
}

/**
 * Any task id answered by more than one file: across the live task directory and
 * the archived one, or twice within the archive itself.
 *
 * The archive is how an item exits the pool, so the two directories must be
 * disjoint and the archive must hold one file per id — and each copy parses
 * fine on its own, so nothing else surfaces the overlap. This is
 * `06-backlog.md`'s missing-axes gate (a task no query can reach is absent
 * work) read in reverse.
 *
 * Compared by id token rather than by full filename, so a rename on either
 * side cannot hide it — and because the id, not the title, is what every CLI
 * lookup resolves.
 *
 * Two causes, both real, hence a message naming both remedies. A live copy can
 * SURVIVE an archive move (delete it), or a genuinely new task can be handed a
 * RECYCLED id (renumber it). The current pinned CLI counts the archive, so the
 * recycled-id cause is expected mainly from a hand-filed task or a task filed
 * in another clone that the allocator cannot see.
 *
 * No bypass env var, unlike `checkOriginIdCollisions`: a rename can make that
 * check spurious, while nothing makes two files answering one id harmless.
 *
 * `dir` names the closed-card directory `archivedFiles` came from — the
 * archive's `tasks/` by default, or the 2.x `completed/` destination for
 * archived Done cards, which the run wires through this same check with its
 * own listing so the messages name the directory the file actually lives in.
 */
export function checkArchiveIdConflicts(
  liveFiles: string[],
  archivedFiles: string[],
  dir: string = CARD_ARCHIVE_TASKS_DIR
): string[] {
  const archivedById = new Map<string, string[]>();
  for (const name of archivedFiles) {
    const id = fileIdToken(name);
    archivedById.set(id, [...(archivedById.get(id) ?? []), name]);
  }
  // Two files under one id INSIDE the archive is the same failure shape one
  // directory over: each looks correct alone, and a last-writer-wins map would
  // compare only one of them and report neither. Accumulating the list closes
  // that cell as a side effect of not overwriting.
  const archiveInternal = [...archivedById.entries()]
    .filter(([, names]) => names.length > 1)
    .map(
      ([id, names]) =>
        `${id} appears ${names.length} times inside ${dir}/: ${names.join(', ')} — ` +
        'the archive is meant to hold one file per id. Delete or renumber the duplicates.'
    );

  return archiveInternal.concat(crossDirIdConflicts(liveFiles, CARD_TASKS_DIR, archivedFiles, dir));
}
