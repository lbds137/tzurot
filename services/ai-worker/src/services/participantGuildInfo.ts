/**
 * Guild-info fallback for the `<participants>` roster.
 *
 * Fill in `guildInfo` for participants this turn's Discord fetch did not
 * observe, from the last-known value persisted by an earlier turn.
 *
 * This is the whole point of the store: `<participants>` is the most
 * cache-sensitive block in the prompt, and a participant whose roster seat
 * comes from DB history while their guild metadata comes from a shorter
 * per-turn fetch would otherwise gain and lose three lines of role metadata
 * as the fetch window slid past them — evicting every cached byte below.
 *
 * Runs as a single batched pass after the map is built rather than inside
 * the loop, so the fallback costs one query per turn regardless of roster
 * size.
 */

import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import {
  getGuildMemberInfos,
  isEmptyGuildInfo,
} from '@tzurot/common-types/services/guildMemberInfoStore';
import type { ParticipantInfo } from './ConversationalRAGTypes.js';

export async function applyStoredGuildInfo(
  prisma: PrismaClient,
  personaMap: Map<string, ParticipantInfo>,
  ownerByPersonaId: Map<string, string>,
  guildId: string | undefined
): Promise<void> {
  if (guildId === undefined || guildId === '') {
    return;
  }

  // An observation with no facts in it renders as nothing, exactly like an
  // absent one — so both are "unobserved" here. Treating only `undefined` as
  // missing would leave the `{ roles: [] }` that a null `msg.member`
  // produces looking like a real observation, and the flicker would survive.
  const needsFallback = [...personaMap.entries()].filter(
    ([, info]) =>
      info.nearbyOnly !== true && (info.guildInfo === undefined || isEmptyGuildInfo(info.guildInfo))
  );
  if (needsFallback.length === 0) {
    return;
  }

  const ownerIds = needsFallback
    .map(([personaId]) => ownerByPersonaId.get(personaId))
    .filter((id): id is string => id !== undefined);
  const stored = await getGuildMemberInfos(prisma, guildId, ownerIds);
  if (stored.size === 0) {
    return;
  }

  for (const [personaId, info] of needsFallback) {
    const ownerId = ownerByPersonaId.get(personaId);
    const fallback = ownerId !== undefined ? stored.get(ownerId) : undefined;
    if (fallback !== undefined) {
      personaMap.set(personaId, { ...info, guildInfo: fallback });
    }
  }
}
