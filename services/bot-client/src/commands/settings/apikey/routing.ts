/**
 * Wallet Routing Subcommand
 * Turns Tzurot's pinned OpenRouter provider routing off or on for the user's
 * own OpenRouter key.
 *
 * Security:
 * - Response is ephemeral (only visible to the user)
 */

import { AIProvider } from '@tzurot/common-types/constants/ai';
import { settingsApikeyRoutingOptions } from '@tzurot/common-types/generated/commandOptions';
import { createLogger } from '@tzurot/common-types/utils/logger';
import type { DeferredCommandContext } from '../../../utils/commandContext/types.js';
import { clientsFor } from '../../../utils/gatewayClients.js';
import { CATALOG } from '../../../ux/catalog/catalog.js';
import { classifyGatewayFailure } from '../../../ux/catalog/classify.js';
import { renderSpec } from '../../../ux/render/render.js';

const logger = createLogger('settings-apikey-routing');

// Bodies only: renderSpec supplies the ✅ / ❌ glyph.
const ROUTING_OPEN_BODY =
  'Routing for your OpenRouter key is now **open**: your requests use your own OpenRouter ' +
  'account settings to pick hosts and decide data collection. Tzurot no longer pins hosts, ' +
  'blocks the forwarders that served broken output, or asks providers not to collect your ' +
  'data on these requests. Turn it back with `/settings apikey routing open:false`. ' +
  'Replacing your key resets this to pinned.';

const ROUTING_PINNED_BODY =
  'Routing for your OpenRouter key is back to **pinned** (default): Tzurot picks the hosts ' +
  'and asks providers not to collect your data.';

const NO_KEY_BODY = 'You have no OpenRouter key set. Add one with `/settings apikey set` first.';

/**
 * Handle /settings apikey routing open:<bool>
 *
 * Receives DeferredCommandContext (ephemeral deferral set by the parent command).
 */
export async function handleRoutingKey(context: DeferredCommandContext): Promise<void> {
  const userId = context.user.id;
  const open = settingsApikeyRoutingOptions(context.interaction).open();

  try {
    const { userClient } = clientsFor(context.interaction);
    const result = await userClient.setWalletKeyRouting(AIProvider.OpenRouter, { optOut: open });

    if (!result.ok) {
      if (result.status === 404) {
        await context.editReply({ content: renderSpec(CATALOG.error.validation(NO_KEY_BODY)) });
        return;
      }
      await context.editReply({
        content: renderSpec(
          classifyGatewayFailure(result, 'API key', { failedAction: 'change key routing' })
        ),
      });
      return;
    }

    await context.editReply({
      content: renderSpec(CATALOG.success.done(open ? ROUTING_OPEN_BODY : ROUTING_PINNED_BODY)),
    });
    logger.info({ userId, open }, 'OpenRouter key routing changed');
  } catch (error) {
    logger.error({ err: error, userId }, 'Unexpected error');
    await context.editReply({
      content: renderSpec(
        classifyGatewayFailure(error, 'API key', { failedAction: 'change key routing' })
      ),
    });
  }
}
