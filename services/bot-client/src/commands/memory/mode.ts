/**
 * Memory Privacy Mode Handlers
 * Handles `/memory mode set` and `/memory mode status`.
 *
 * All confirmation and status copy is built from the gateway RESPONSE via
 * `modeText.ts`, never from the request options.
 */

import type { UserClient } from '@tzurot/clients';
import {
  memoryModeSetOptions,
  memoryModeStatusOptions,
} from '@tzurot/common-types/generated/commandOptions';
import {
  MEMORY_MODE_DURATIONS,
  SESSION_MODES,
  type MemoryModeDuration,
  type SessionMode,
} from '@tzurot/common-types/types/memory-modes';
import { createLogger } from '@tzurot/common-types/utils/logger';
import type { DeferredCommandContext } from '../../utils/commandContext/types.js';
import { clientsFor } from '../../utils/gatewayClients.js';
import { CATALOG } from '../../ux/catalog/catalog.js';
import { classifyGatewayFailure } from '../../ux/catalog/classify.js';
import { renderSpec } from '../../ux/render/render.js';
import { getPersonalityName } from './autocomplete.js';
import { formatModeSetReply, formatModeStatusReply } from './modeText.js';
import { resolveMemoryModeTargetOrReply } from './resolveHelpers.js';

const logger = createLogger('memory-mode');

const MODE_RESOURCE = 'memory mode';

function isSessionMode(value: string): value is SessionMode {
  return (SESSION_MODES as readonly string[]).includes(value);
}

function isMemoryModeDuration(value: string): value is MemoryModeDuration {
  return Object.hasOwn(MEMORY_MODE_DURATIONS, value);
}

/**
 * Fetch the global `'all'` session when a per-character write ended up with a
 * stricter `effectiveMode` than `entry.mode`. Returns `null` if the secondary
 * read fails or finds no `'all'` entry so callers can still confirm the write
 * with the clean fallback line.
 */
export async function fetchAllSessionForOverride(
  userClient: UserClient,
  userId: string
): Promise<{ mode: SessionMode; expiresAt: string | null } | null> {
  try {
    const allResult = await userClient.getSessionModes({ personalityId: 'all' });
    if (!allResult.ok) {
      logger.warn(
        { userId, status: allResult.status },
        'Secondary read of global all mode failed after write'
      );
      return null;
    }
    const allEntry = allResult.data.sessions.find(session => session.personalityId === 'all');
    if (allEntry === undefined) {
      return null;
    }
    return { mode: allEntry.mode, expiresAt: allEntry.expiresAt };
  } catch (error) {
    logger.warn({ err: error, userId }, 'Secondary read of global all mode threw after write');
    return null;
  }
}

/**
 * Handle `/memory mode set`
 */
export async function handleModeSet(context: DeferredCommandContext): Promise<void> {
  const userId = context.user.id;
  const { userClient } = clientsFor(context.interaction);
  const options = memoryModeSetOptions(context.interaction);
  const modeInput = options.mode();
  const characterInput = options.character();
  const timeframeInput = options.timeframe();

  if (!isSessionMode(modeInput)) {
    logger.warn({ userId, modeInput }, 'Invalid session mode option');
    await context.editReply({
      content: renderSpec(
        CATALOG.error.validation('Invalid mode. Please pick one of the provided choices.')
      ),
    });
    return;
  }

  let duration: MemoryModeDuration | undefined;
  if (modeInput !== 'normal') {
    const rawDuration = timeframeInput ?? 'forever';
    if (!isMemoryModeDuration(rawDuration)) {
      logger.warn({ userId, rawDuration }, 'Invalid mode timeframe option');
      await context.editReply({
        content: renderSpec(
          CATALOG.error.validation('Invalid timeframe. Please pick one of the provided choices.')
        ),
      });
      return;
    }
    duration = rawDuration;
  }

  try {
    const resolved = await resolveMemoryModeTargetOrReply(context, userClient, characterInput);
    if (resolved === null) {
      return;
    }

    const result = await userClient.setSessionMode(
      duration === undefined
        ? { personalityId: resolved.id, mode: modeInput }
        : { personalityId: resolved.id, mode: modeInput, duration }
    );

    if (!result.ok) {
      logger.warn(
        { userId, personalityId: resolved.id, mode: modeInput, duration, status: result.status },
        'Set session mode failed'
      );
      await context.editReply({
        content: renderSpec(
          classifyGatewayFailure(result, MODE_RESOURCE, { failedAction: 'update memory mode' })
        ),
      });
      return;
    }

    const data = result.data;
    const needsAllDetails =
      data.entry.personalityId !== 'all' && data.effectiveMode !== data.entry.mode;
    const allSession = needsAllDetails
      ? await fetchAllSessionForOverride(userClient, userId)
      : undefined;

    const characterName =
      data.entry.personalityId === 'all'
        ? null
        : (data.personalityName ?? resolved.name ?? data.entry.personalityId);

    const content = formatModeSetReply({
      entry: data.entry,
      effectiveMode: data.effectiveMode,
      previousMode: data.previousMode,
      characterName,
      allSession,
    });

    await context.editReply({ content });

    logger.info(
      {
        userId,
        personalityId: data.entry.personalityId,
        mode: data.entry.mode,
        effectiveMode: data.effectiveMode,
        previousMode: data.previousMode,
      },
      'Memory mode updated'
    );
  } catch (error) {
    logger.error({ err: error, userId }, 'Unexpected error setting memory mode');
    await context.editReply({
      content: renderSpec(
        classifyGatewayFailure(error, MODE_RESOURCE, { failedAction: 'update memory mode' })
      ),
    });
  }
}

/**
 * Handle `/memory mode status` (and repointed `/memory fresh|incognito status`).
 */
export async function handleModeStatus(
  context: DeferredCommandContext,
  trailingNote?: string
): Promise<void> {
  const userId = context.user.id;
  const { userClient } = clientsFor(context.interaction);
  const options = memoryModeStatusOptions(context.interaction);
  const characterInput = options.character();

  try {
    let resolved: { id: string; name: string | null } | null = null;
    if (characterInput !== null && characterInput.toLowerCase() !== 'all') {
      resolved = await resolveMemoryModeTargetOrReply(context, userClient, characterInput);
      if (resolved === null) {
        return;
      }
    }

    const result =
      resolved === null
        ? await userClient.getSessionModes({})
        : await userClient.getSessionModes({ personalityId: resolved.id });

    if (!result.ok) {
      logger.warn({ userId, status: result.status }, 'Session mode status failed');
      await context.editReply({
        content: renderSpec(
          classifyGatewayFailure(result, 'memory mode status', { operation: 'read' })
        ),
      });
      return;
    }

    const { sessions, effectiveMode } = result.data;

    const namedSessions = await Promise.all(
      sessions.map(async entry => {
        if (entry.personalityId === 'all') {
          return { entry, characterName: null };
        }
        if (resolved?.id === entry.personalityId && resolved.name !== null) {
          return { entry, characterName: resolved.name };
        }
        const name = await getPersonalityName(userClient, entry.personalityId);
        return { entry, characterName: name ?? entry.personalityId };
      })
    );

    const queriedCharacter =
      resolved !== null && effectiveMode !== null
        ? { name: resolved.name ?? resolved.id, effectiveMode }
        : undefined;

    const content = formatModeStatusReply({
      sessions: namedSessions,
      queriedCharacter,
      trailingNote,
    });

    await context.editReply({ content });

    logger.info({ userId, sessionCount: sessions.length }, 'Memory mode status checked');
  } catch (error) {
    logger.error({ err: error, userId }, 'Unexpected error checking memory mode status');
    await context.editReply({
      content: renderSpec(
        classifyGatewayFailure(error, 'memory mode status', { operation: 'read' })
      ),
    });
  }
}
