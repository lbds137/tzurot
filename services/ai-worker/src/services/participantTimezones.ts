/**
 * Participant timezone attachment — the batched read behind fix A of the
 * participant-timezone work.
 *
 * Timezone is a fact about the PERSON, not the costume — one human may appear
 * in the roster under two personas, and both entries read the same setting.
 * One bounded query over the owner ids the roster loop collected (same shape
 * as the guild-info store pass), never a per-participant query.
 *
 * DB null means the user never set a timezone (existing UTC rows were
 * backfilled to null). Null maps to `undefined` AT THE SOURCE here, and
 * undefined is the "never set" marker through the whole render chain: the
 * formatter emits no <timezone> element for it. No 'UTC' fallback is applied
 * on this path — functional readers that need a concrete zone default it
 * themselves (UserService.getUserTimezone).
 */

import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { type ParticipantInfo } from './ConversationalRAGTypes.js';

export async function attachOwnerTimezones(
  personaMap: Map<string, ParticipantInfo>,
  ownerByPersonaId: Map<string, string | undefined>,
  prisma: PrismaClient
): Promise<void> {
  const ownerIds = [
    ...new Set([...ownerByPersonaId.values()].filter((id): id is string => id !== undefined)),
  ];
  if (ownerIds.length === 0) {
    return;
  }

  const users = await prisma.user.findMany({
    where: { id: { in: ownerIds } },
    select: { id: true, timezone: true },
    take: ownerIds.length,
  });
  if (users.length === 0) {
    return;
  }

  // DB null -> undefined AT THE SOURCE: null must never flow into any
  // queued context or ParticipantInfo.
  const timezoneByOwnerId = new Map(users.map(user => [user.id, user.timezone ?? undefined]));

  for (const [personaId, info] of personaMap) {
    const ownerId = ownerByPersonaId.get(personaId);
    const timezone = ownerId !== undefined ? timezoneByOwnerId.get(ownerId) : undefined;
    if (timezone !== undefined) {
      personaMap.set(personaId, { ...info, timezone });
    }
  }
}
