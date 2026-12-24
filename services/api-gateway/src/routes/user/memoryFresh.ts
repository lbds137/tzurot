/**
 * User Memory Fresh Routes
 * Fresh mode management - temporarily disable memory READING. Replies skip the
 * character's long-term memories of the user, the recent-days recap and history
 * from other channels; nothing is deleted (the write-side sibling is incognito
 * mode, which disables saving).
 *
 * GET /api/user/memory/fresh - Get current fresh status (optional
 *   `personalityId` query filters to sessions that apply to that character)
 * POST /api/user/memory/fresh - Enable fresh mode
 * DELETE /api/user/memory/fresh - Disable fresh mode
 *
 * All three are the shared memory-mode handlers (see memoryModeHandlers.ts).
 * The gateway reads the session when a message arrives and the job carries the
 * result as its turn mode; the ai-worker never reads the `fresh:` Redis keys.
 * The generated mounts.ts registers the handler exports directly — there is no
 * local router factory.
 */

import { userRoutes } from '@tzurot/clients';
import { createMemoryModeHandlers } from './memoryModeHandlers.js';

const freshHandlers = createMemoryModeHandlers(
  'fresh',
  {
    alreadyActive: name =>
      `Fresh mode is already active for ${name}. Disable it first to change duration.`,
    enabled: (name, durationLabel) =>
      `🌱 Fresh mode enabled for ${name} (${durationLabel}). Replies won't use your memories, the recap of recent days or your history from other channels — memories are kept, just not used.`,
    notActive: name => `Fresh mode was not active for ${name}.`,
    disabled: name =>
      `🌱 Fresh mode disabled for ${name}. Replies will use your memories again, plus the recap of recent days and your history from other channels where those are turned on.`,
  },
  userRoutes.getFreshStatus
);

// ===== Handler factories ===================================================

/** GET /api/user/memory/fresh */
export const handleGetFreshStatus = freshHandlers.handleStatus;

/** POST /api/user/memory/fresh */
export const handleEnableFresh = freshHandlers.handleEnable;

/** DELETE /api/user/memory/fresh */
export const handleDisableFresh = freshHandlers.handleDisable;
