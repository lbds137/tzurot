/**
 * Reference Crawler
 *
 * Performs BFS traversal to collect referenced messages
 * Separates graph traversal from formatting/presentation
 */

import type { Message } from 'discord.js';
import { createLogger } from '@tzurot/common-types/utils/logger';
import {
  isDuplicateReference,
  isBotAuthoredReference,
} from '@tzurot/common-types/utils/referenceEnrichment';
import { isBotTranscriptReply } from '../../services/channelFetcher/messageTypeFilters.js';
import { hasVoiceAttachments } from '../../utils/forwardedMessageUtils.js';
import { eligibleLinkPosterId } from '../../utils/linkPosterAccess.js';
import type { IReferenceStrategy } from './strategies/IReferenceStrategy.js';
import { type ReferenceMetadata, type ReferenceResult, ReferenceType } from './types.js';
import { type LinkExtractor } from './LinkExtractor.js';

const logger = createLogger('ReferenceCrawler');

/**
 * Options for reference crawler
 */
interface ReferenceCrawlerOptions {
  /** Maximum references to collect */
  maxReferences: number;
  /** Extraction strategies to use */
  strategies: IReferenceStrategy[];
  /** Link extractor for fetching messages */
  linkExtractor: LinkExtractor;
  /** Discord message IDs from conversation history (for deduplication) */
  conversationHistoryMessageIds?: Set<string>;
  /** Conversation history timestamps (for time-based fallback matching) */
  conversationHistoryTimestamps?: Date[];
}

/**
 * Result of crawling references
 */
interface CrawlResult {
  /** Map of message ID to message and metadata */
  messages: Map<string, { message: Message; metadata: ReferenceMetadata }>;
  /** Total depth reached */
  maxDepth: number;
}

/**
 * Crawls message references using BFS
 */
export class ReferenceCrawler {
  private readonly maxReferences: number;
  private readonly strategies: IReferenceStrategy[];
  private readonly linkExtractor: LinkExtractor;
  private readonly conversationHistoryMessageIds: Set<string>;
  private readonly conversationHistoryTimestamps: Date[];

  constructor(options: ReferenceCrawlerOptions) {
    this.maxReferences = options.maxReferences;
    this.strategies = options.strategies;
    this.linkExtractor = options.linkExtractor;
    this.conversationHistoryMessageIds = options.conversationHistoryMessageIds ?? new Set();
    this.conversationHistoryTimestamps = options.conversationHistoryTimestamps ?? [];
  }

  /**
   * Crawl references starting from root message using BFS
   * @param rootMessage - Starting message
   * @returns Crawl result with fetched messages and metadata
   */
  // eslint-disable-next-line sonarjs/cognitive-complexity -- BFS traversal with reply chain following, link extraction, depth tracking, and deduplication across sources
  async crawl(rootMessage: Message): Promise<CrawlResult> {
    const extractedMessageIds = new Set<string>();
    const messages = new Map<string, { message: Message; metadata: ReferenceMetadata }>();

    // BFS queue: [message, depth]
    interface QueueItem {
      message: Message;
      depth: number;
      discordUrl?: string;
    }
    const queue: QueueItem[] = [{ message: rootMessage, depth: 0 }];

    let maxDepth = 0;

    // BFS traversal
    while (queue.length > 0 && messages.size < this.maxReferences) {
      const current = queue.shift();
      if (current === undefined) {
        continue;
      }
      const { message: currentMessage, depth } = current;

      maxDepth = Math.max(maxDepth, depth);

      logger.debug(
        {
          messageId: currentMessage.id,
          depth,
          queueLength: queue.length,
          extractedCount: messages.size,
        },
        'Processing message at depth level'
      );

      // Extract references using all strategies
      const referenceResults = await this.extractReferencesFromMessage(currentMessage);

      // Fetch and queue referenced messages
      for (const refResult of referenceResults) {
        // Skip if already extracted
        if (extractedMessageIds.has(refResult.messageId)) {
          continue;
        }

        const referencedMessage = await this.fetchAndRetargetReference(
          refResult,
          currentMessage,
          rootMessage,
          extractedMessageIds
        );

        if (!referencedMessage) {
          continue;
        }

        // A retarget can converge on an already-processed message: several
        // transcript chunks reply to one voice message, so two distinct
        // pre-retarget ids can resolve to the same parent. The pre-retarget
        // guard above cannot see that, so re-check the RESOLVED id before
        // storing or queueing it again.
        if (
          referencedMessage.id !== refResult.messageId &&
          extractedMessageIds.has(referencedMessage.id)
        ) {
          continue;
        }

        const isDeduplicated = !this.shouldIncludeReference(referencedMessage);

        if (isDeduplicated) {
          // Preserve as lightweight stub (no BFS traversal from stubs)
          this.addToResults({
            message: referencedMessage,
            depth: depth + 1,
            discordUrl: refResult.discordUrl,
            isDeduplicated: true,
            extractedIds: extractedMessageIds,
            messages,
          });
          continue;
        }

        if (messages.size >= this.maxReferences) {
          break;
        }

        // Add full reference and queue for further traversal
        this.addToResults({
          message: referencedMessage,
          depth: depth + 1,
          discordUrl: refResult.discordUrl,
          isDeduplicated: false,
          extractedIds: extractedMessageIds,
          messages,
        });

        if (messages.size < this.maxReferences) {
          queue.push({
            message: referencedMessage,
            depth: depth + 1,
            discordUrl: refResult.discordUrl,
          });
        }
      }
    }

    logger.info(
      {
        totalReferences: messages.size,
        maxDepth,
      },
      'BFS crawl complete'
    );

    return { messages, maxDepth };
  }

  /**
   * Fetch the message a reference result points at, then apply the transcript
   * retarget hop. Records `refResult.messageId` in `extractedMessageIds` on
   * success — the pre-retarget id, in addition to the resolved id that
   * `addToResults` records later — so a second reference path to the same
   * transcript is recognized as already-processed instead of re-fetching and
   * re-crawling it. No-op when retarget didn't apply (the two ids are equal).
   * @returns The resolved (possibly retargeted) message, or `null` if it
   *   could not be fetched by either the reply or link path
   */
  private async fetchAndRetargetReference(
    refResult: ReferenceResult,
    currentMessage: Message,
    rootMessage: Message,
    extractedMessageIds: Set<string>
  ): Promise<Message | null> {
    let referencedMessage: Message | null = null;

    // For reply references, use the direct fetchReference() method if available
    if (refResult.type === ReferenceType.REPLY && currentMessage.reference) {
      try {
        referencedMessage = await currentMessage.fetchReference();
      } catch (error) {
        logger.debug(
          {
            messageId: currentMessage.id,
            referencedMessageId: refResult.messageId,
            error: (error as Error).message,
          },
          'Failed to fetch reply reference'
        );
      }
    }

    // For link references or if fetchReference failed, use LinkExtractor.
    // Pass rootMessage so nested links are checked against the root invoking
    // user's channel access rather than an intermediate message author's
    // access. A link found in a message OTHER than the root additionally
    // carries that message's own poster requirement: a carrier with no
    // eligible poster (webhook- or bot-authored) is skipped here — fail
    // closed — and one with a poster forwards it for the extractor's access
    // check. A link in the root message, and REPLY references, check the
    // invoking user alone (as before).
    const linkCarrier =
      refResult.type === ReferenceType.LINK && currentMessage !== rootMessage
        ? currentMessage
        : undefined;
    if (linkCarrier !== undefined && eligibleLinkPosterId(linkCarrier) === null) {
      return null;
    }
    referencedMessage ??=
      linkCarrier === undefined
        ? await this.linkExtractor.fetchMessageFromLink(
            {
              guildId: refResult.guildId,
              channelId: refResult.channelId,
              messageId: refResult.messageId,
              fullUrl: refResult.discordUrl ?? '',
            },
            rootMessage
          )
        : await this.linkExtractor.fetchMessageFromLink(
            {
              guildId: refResult.guildId,
              channelId: refResult.channelId,
              messageId: refResult.messageId,
              fullUrl: refResult.discordUrl ?? '',
            },
            rootMessage,
            linkCarrier
          );

    if (!referencedMessage) {
      return null;
    }

    referencedMessage = await this.retarget(referencedMessage, currentMessage);
    extractedMessageIds.add(refResult.messageId);

    return referencedMessage;
  }

  /** Store a fetched reference in the results map with metadata */
  private addToResults(opts: {
    message: Message;
    depth: number;
    discordUrl?: string;
    isDeduplicated: boolean;
    extractedIds: Set<string>;
    messages: Map<string, { message: Message; metadata: ReferenceMetadata }>;
  }): void {
    opts.extractedIds.add(opts.message.id);
    if (opts.messages.size < this.maxReferences) {
      opts.messages.set(opts.message.id, {
        message: opts.message,
        metadata: {
          messageId: opts.message.id,
          depth: opts.depth,
          timestamp: opts.message.createdAt,
          discordUrl: opts.discordUrl,
          ...(opts.isDeduplicated ? { isDeduplicated: true } : {}),
        },
      });
    }
  }

  /**
   * Retarget a resolved transcript message one hop, to the voice message
   * it replies to.
   *
   * A reply or pasted link resolving to the bot's voice-transcript message
   * resolves (via `fetchReference`/link fetch) to the transcript itself —
   * author is the bot, content is the user's own transcribed speech — so
   * without this hop the referenced message misattributes the user's words
   * to the bot.
   *
   * The stage-1 predicate (`isBotTranscriptReply`) matches any bot reply
   * carrying content, so the voice-attachment check on the fetched parent is
   * what discriminates a real transcript from the bot's other reply-shaped
   * notices (verification prompts, maintenance notices, error replies). A bot
   * notice that is itself a reply to a voice message still retargets — same
   * conversation locus, and attributing the voice sender's transcript is more
   * correct than attributing the notice text to the bot.
   *
   * @param referencedMessage - The message resolved by the caller's reply/link fetch
   * @param currentMessage - The message the reference was extracted from (source of `client.user`)
   * @returns The parent voice message when the retarget applies; otherwise `referencedMessage` unchanged
   */
  private async retarget(referencedMessage: Message, currentMessage: Message): Promise<Message> {
    const botUserId = currentMessage.client.user?.id;
    if (botUserId === undefined || !isBotTranscriptReply(referencedMessage, botUserId)) {
      return referencedMessage;
    }

    try {
      const parent = await referencedMessage.fetchReference();
      if (hasVoiceAttachments(parent)) {
        logger.debug(
          { messageId: referencedMessage.id, parentMessageId: parent.id },
          'Retargeted transcript reply to its voice message'
        );
        return parent;
      }
    } catch (error) {
      logger.debug(
        {
          messageId: referencedMessage.id,
          error: (error as Error).message,
        },
        'Failed to fetch transcript reply parent; keeping resolved message'
      );
    }

    return referencedMessage;
  }

  /**
   * Extract all references from a message using configured strategies
   * @param message - Message to extract from
   * @returns Combined results from all strategies
   */
  private async extractReferencesFromMessage(message: Message): Promise<ReferenceResult[]> {
    const allResults = await Promise.all(
      this.strategies.map(strategy => strategy.extract(message))
    );

    return allResults.flat();
  }

  /**
   * Check if a referenced message should be included or excluded as duplicate.
   * Delegates to the shared `isDuplicateReference` kernel (the same decision
   * the worker-side assembler re-runs from raw reference snapshots).
   * @param message - Discord message to check
   * @returns True if message should be included, false if it's a duplicate
   */
  private shouldIncludeReference(message: Message): boolean {
    return !isDuplicateReference(
      {
        discordMessageId: message.id,
        timestampMs: message.createdAt.getTime(),
        isWebhookOrBotAuthored: isBotAuthoredReference({
          authorIsBot: message.author.bot,
          webhookId: message.webhookId,
        }),
      },
      {
        messageIds: this.conversationHistoryMessageIds,
        timestamps: this.conversationHistoryTimestamps,
      },
      Date.now()
    );
  }
}
