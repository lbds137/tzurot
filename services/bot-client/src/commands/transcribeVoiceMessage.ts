/**
 * "Transcribe Voice Message" — user-installable message context-menu command.
 *
 * Right-click any voice message (in a DM, group DM, or server) → Apps →
 * Transcribe Voice Message. Discord forwards only that single message to the
 * bot; the transcript is posted back as the interaction reply (public by
 * default; Discord enforces ephemeral where USE_EXTERNAL_APPS is off).
 *
 * Uses `deferralMode: 'none'` so synchronous validation (not a voice message,
 * or our own TTS output) replies ephemerally before any `await`, while valid
 * voice messages immediately call `deferReply()` as the first `await`.
 */

import {
  ApplicationCommandType,
  AttachmentBuilder,
  ContextMenuCommandBuilder,
  MessageFlags,
} from 'discord.js';
import { DISCORD_LIMITS } from '@tzurot/common-types/constants/discord';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { defineContextMenuCommand } from '../utils/defineCommand.js';
import {
  classifyOwnBotVoiceAudio,
  classifyTranscriptionErrorMessage,
  formatProviderAttribution,
  formatTranscriptReplyContent,
  resolveVoiceTranscriptionAttachments,
  transcribeVoiceAttachments,
} from '../utils/voiceTranscriptionHelper.js';
import { CATALOG } from '../ux/catalog/catalog.js';
import { renderSpec } from '../ux/render/render.js';

const logger = createLogger('transcribe-voice-context-menu');

export default defineContextMenuCommand({
  data: new ContextMenuCommandBuilder()
    .setName('Transcribe Voice Message')
    .setType(ApplicationCommandType.Message),
  userInstallable: true,
  deferralMode: 'none',

  execute: async interaction => {
    const target = interaction.targetMessage;
    const attachments = resolveVoiceTranscriptionAttachments(target);

    if (attachments.length === 0) {
      await interaction.reply({
        content: renderSpec(
          CATALOG.error.validation('That message does not contain a voice message.')
        ),
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const botUserId = interaction.client.user?.id;
    if (
      target.author.id === botUserId ||
      classifyOwnBotVoiceAudio(attachments, botUserId) !== null
    ) {
      await interaction.reply({
        content: renderSpec(
          CATALOG.info.note(
            "That voice message was spoken by one of my characters — I don't re-transcribe my own audio."
          )
        ),
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    await interaction.deferReply();

    try {
      const result = await transcribeVoiceAttachments(attachments, {
        userId: interaction.user.id,
        channelId: interaction.channelId,
        checkCacheFirst: false,
        enforceQuota: true,
        bypassCache: true,
        targetMessageId: target.id,
      });

      const attribution = formatProviderAttribution(result.provider, result.footerStyle);
      const reply = formatTranscriptReplyContent(
        result.content,
        attribution,
        DISCORD_LIMITS.MESSAGE_LENGTH
      );

      if (!reply.overflow) {
        await interaction.editReply({
          content: reply.content,
          allowedMentions: { parse: [] },
        });
      } else {
        const file = new AttachmentBuilder(Buffer.from(result.content, 'utf-8'), {
          name: 'transcript.txt',
        });
        await interaction.editReply({
          content: reply.content,
          files: [file],
          allowedMentions: { parse: [] },
        });
      }

      logger.info(
        {
          targetMessageId: target.id,
          chars: result.content.length,
          overflow: reply.overflow,
          fromCache: result.fromCache,
        },
        'Transcribed voice message via context menu'
      );
    } catch (error) {
      logger.error(
        { err: error, targetMessageId: target.id },
        'Error transcribing voice message via context menu'
      );
      await interaction.editReply({
        content: renderSpec(
          CATALOG.error.gatewayRejection(classifyTranscriptionErrorMessage(error))
        ),
        allowedMentions: { parse: [] },
      });
    }
  },
});
