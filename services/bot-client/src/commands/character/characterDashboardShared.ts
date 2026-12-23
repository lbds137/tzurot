/**
 * Shared open-dashboard flow for the two character cascade dashboards
 * (`/character overrides` — any user's own tier, and `/character settings`
 * — creator-only personality defaults). The flow is identical: resolve the
 * character by slug, 404 politely, resolve the relevant cascade tier,
 * convert to dashboard data, open the settings dashboard. What differs is
 * pure configuration — the dashboard config, which cascade endpoint to
 * resolve (the one callback), the source tier, and the error-copy noun —
 * so this stays a directory-LOCAL helper: same-family duplication gets a
 * same-family solution, not a top-level utility.
 */

import { type ResolvedConfigOverrides } from '@tzurot/common-types/schemas/api/configOverrides';
import type { createLogger } from '@tzurot/common-types/utils/logger';
import type { UserClient } from '@tzurot/clients';
import type { DeferredCommandContext } from '../../utils/commandContext/types.js';
import { clientsFor } from '../../utils/gatewayClients.js';
import { CATALOG } from '../../ux/catalog/catalog.js';
import { classifyGatewayFailure, type GatewayResultFailure } from '../../ux/catalog/classify.js';
import { renderSpec } from '../../ux/render/render.js';
import {
  type SettingsDashboardConfig,
  type SettingsData,
  createSettingsDashboard,
} from '../../utils/dashboard/settings/index.js';
import { convertCascadeToSettingsData } from '../../utils/dashboard/settings/settingsUpdateFactory.js';

type Logger = ReturnType<typeof createLogger>;

export interface CharacterDashboardSpec {
  dashboardConfig: SettingsDashboardConfig;
  /** Which cascade the dashboard shows — feeds the source-indicator badges. */
  sourceTier: 'user-personality' | 'personality';
  /** The one genuine divergence: which cascade endpoint backs this view. The
   *  trailing channelId (undefined outside a channel) carries the invoking channel so channel-aware
   *  resolvers can scope the resolution; channel-blind resolvers ignore it. */
  resolveCascade: (
    userClient: UserClient,
    personalityId: string,
    channelId: string | undefined
  ) => Promise<{ ok: true; data: ResolvedConfigOverrides } | GatewayResultFailure>;
  /** Error-copy noun — narrowed so a future caller can't typo it silently. */
  noun: 'overrides' | 'settings';
  logger: Logger;
  /** Values shown beside the cascade's, read at open. Must resolve on failure
   *  (with no values) so the dashboard still opens. */
  loadExtraData?: (
    interaction: DeferredCommandContext['interaction'],
    character: { id: string; slug: string }
  ) => Promise<SettingsData>;
}

/** Open a character cascade dashboard: slug → personality → cascade → dashboard. */
export async function openCharacterCascadeDashboard(
  context: DeferredCommandContext,
  characterSlug: string,
  spec: CharacterDashboardSpec
): Promise<void> {
  const { dashboardConfig, sourceTier, resolveCascade, noun, logger, loadExtraData } = spec;
  const userId = context.user.id;

  logger.debug({ characterSlug, userId }, 'Opening dashboard');

  try {
    const { userClient } = clientsFor(context.interaction);

    const result = await userClient.getPersonality(characterSlug);

    if (!result.ok) {
      if (result.status === 404) {
        await context.editReply({
          content: renderSpec(CATALOG.error.notFound('Character', { name: characterSlug })),
        });
        return;
      }
      logger.warn({ error: result.error, characterSlug }, 'Fetch failed');
      // The fail-arm carries the transport kind — classify it directly.
      await context.editReply({
        content: renderSpec(classifyGatewayFailure(result, 'character', { operation: 'read' })),
      });
      return;
    }

    const personality = result.data.personality;

    // Independent reads, so they run together; `loadExtraData` must resolve on failure.
    const [cascadeResult, extraData] = await Promise.all([
      resolveCascade(
        userClient,
        personality.id,
        // Null outside a guild/DM context — normalized so the query param is
        // simply omitted.
        context.interaction.channelId ?? undefined
      ),
      loadExtraData?.(context.interaction, personality),
    ]);

    if (!cascadeResult.ok) {
      // Log the raw failure detail; the user copy is classified by kind
      // (transient vs. surfaced gateway message) but stays terse.
      logger.warn(
        { characterSlug, personalityId: personality.id, error: cascadeResult.error },
        'Cascade resolve failed'
      );
      await context.editReply({
        content: renderSpec(
          classifyGatewayFailure(cascadeResult, 'config settings', { operation: 'read' })
        ),
      });
      return;
    }

    const cascadeData = convertCascadeToSettingsData(cascadeResult.data, sourceTier);

    await createSettingsDashboard(context.interaction, {
      config: dashboardConfig,
      data: { ...cascadeData, ...extraData },
      entityId: personality.id,
      entitySlug: personality.slug,
      entityName: `${personality.name} (${personality.slug})`,
      userId,
    });

    logger.info({ characterSlug, userId }, 'Dashboard opened');
  } catch (error) {
    logger.error({ err: error, characterSlug }, 'Error opening dashboard');

    await context.editReply({
      content: renderSpec(
        classifyGatewayFailure(error, 'character', {
          operation: 'read',
          failedAction: `open the ${noun} dashboard`,
        })
      ),
    });
  }
}
