/**
 * AssetDescriptionStore — the tier-3 durable home for vision descriptions of
 * shared Discord assets (stickers now, custom emoji when that work lands),
 * backed by the `discord_asset_descriptions` table.
 *
 * Why a table at all: a vision description costs a model call and the asset it
 * describes is immutable and shared across every user who ever sends it — the
 * exact shape the durability tiers call tier 3. The Redis canonical cache
 * (`VisionDescriptionCache`, 1h TTL) is the read-through L1 above this table;
 * a Redis flush or a >1h gap falls through to `getBySnowflake` instead of
 * re-billing the vision call. Sticker snowflakes are stable for the asset's
 * lifetime (an image edit mints a new id), so the key never needs
 * invalidation.
 *
 * Write-once contract: `storeIfAbsent` is create-only — on a unique-violation
 * (P2002) the call is a benign no-op, and an existing row is never rewritten.
 * A description minted once stands forever; the table carries no `updatedAt`
 * because there is nothing to update.
 *
 * Every method is failure-tolerant: a Prisma error logs a WARN (snowflake and
 * kind only — never the name or the description text) and degrades to "no
 * durable copy" / "durable write skipped". A DB hiccup must never fail a
 * vision turn.
 *
 * Wiring mirrors the `registerSystemSettings` contract: the store needs a
 * `PrismaClient`, which exists only in `main()`, while `describeImage` sits
 * several layers below anything holding one — so the wired instance is
 * registered at boot and read through `getAssetDescriptionStore()`. An absent
 * registration (boot order, tests, a caller outside ai-worker) means the
 * durable layer is dormant: readers treat `undefined` as a miss and writers
 * skip the write. See `DescriptionPromptService` for the same pattern.
 */

import { Prisma, type PrismaClient } from '@tzurot/common-types/services/prisma';
import { type AttachmentDescriptionAttribution } from '@tzurot/common-types/types/diagnostic';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { visionDescriptionCache } from '../../redis.js';

const logger = createLogger('AssetDescriptionStore');

/** A durable asset-description row, as stored. */
export interface AssetDescriptionRow {
  /** Discord sticker or emoji snowflake — the asset's stable identity. */
  snowflake: string;
  /** Asset kind: 'sticker' | 'emoji'. */
  kind: string;
  /** Discord-side asset name (sticker name / emoji shortcode) at describe time. */
  name: string;
  /** Vision description — the durable copy behind the Redis canonical cache. */
  description: string;
  /** Vision model that produced `description`. */
  model: string;
  /** Vision tier of `model`, recorded at write time. */
  tier: number;
  /** When the description was minted. */
  createdAt: Date;
}

/** Input for `storeIfAbsent` — the fields a fresh describe contributes. */
export interface StoreAssetDescriptionInput {
  snowflake: string;
  kind: 'sticker' | 'emoji';
  name: string;
  description: string;
  model: string;
  tier: number;
}

export class AssetDescriptionStore {
  constructor(private readonly prisma: PrismaClient) {}

  /**
   * The durable description for a shared asset, or `null` when none exists.
   * A Prisma failure (DB hiccup) degrades to `null` — the caller proceeds as
   * if the durable layer had never heard of this asset.
   */
  async getBySnowflake(snowflake: string): Promise<AssetDescriptionRow | null> {
    try {
      return await this.prisma.discordAssetDescription.findUnique({ where: { snowflake } });
    } catch (error) {
      logger.warn(
        { err: error, snowflake },
        'Durable asset-description read failed — proceeding without the durable copy'
      );
      return null;
    }
  }

  /**
   * Mint the durable row for a shared asset — create-only, never update. If a
   * row already exists (P2002 on the `snowflake` PK) the call is a benign
   * no-op: the first description a minter wrote stands, and this caller's
   * fresher copy still lands in the Redis L1. Any other Prisma failure logs a
   * WARN and skips the write — the Redis canonical cache still carries the
   * description for its TTL.
   */
  async storeIfAbsent(input: StoreAssetDescriptionInput): Promise<void> {
    try {
      await this.prisma.discordAssetDescription.create({
        data: {
          snowflake: input.snowflake,
          kind: input.kind,
          name: input.name,
          description: input.description,
          model: input.model,
          tier: input.tier,
        },
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        logger.debug(
          { snowflake: input.snowflake, kind: input.kind },
          'Durable asset-description row already exists — write-once holds'
        );
        return;
      }
      logger.warn(
        { err: error, snowflake: input.snowflake, kind: input.kind },
        'Durable asset-description write failed — durable copy skipped'
      );
    }
  }
}

let ambientInstance: AssetDescriptionStore | null = null;

/** Register the wired instance (once at boot, per process). */
export function registerAssetDescriptionStore(store: AssetDescriptionStore): void {
  ambientInstance = store;
}

/**
 * The wired store, or `undefined` when none is registered (boot order, tests,
 * a process outside ai-worker's `main()`). `undefined` means the durable
 * layer is dormant: readers proceed as if the row were missing, writers skip
 * the write.
 */
export function getAssetDescriptionStore(): AssetDescriptionStore | undefined {
  return ambientInstance ?? undefined;
}

/** Test-only: clear the ambient registration between suites. */
export function resetAssetDescriptionStoreRegistration(): void {
  ambientInstance = null;
}

/**
 * The describe gates' durable read for sticker attachments: the tier-3 row for
 * this asset, with the Redis canonical entry re-promoted under the ROW's own
 * model on a hit. Returns the description on a hit, `null` on a miss, a
 * non-sticker attachment, a missing asset id, or a dormant durable layer.
 *
 * The describe gates place this call after the canonical-cache miss and BEFORE
 * the negative-cache check: the asset was described successfully once, so a
 * later transient-failure entry must not re-trigger a vision call for it.
 */
export async function tryDescribeDurableSticker(
  cacheKeyOptions: { attachmentId?: string; url: string; model?: string },
  attachment: { id?: string; isSticker?: boolean },
  notifyAttribution: (attribution: AttachmentDescriptionAttribution) => void
): Promise<string | null> {
  if (attachment.isSticker !== true || attachment.id === undefined) {
    return null;
  }
  const store = getAssetDescriptionStore();
  if (store === undefined) {
    return null;
  }
  const durable = await store.getBySnowflake(attachment.id);
  if (durable === null) {
    return null;
  }
  notifyAttribution({ model: durable.model, fromCache: true });
  await visionDescriptionCache.store(
    { ...cacheKeyOptions, model: durable.model },
    durable.description
  );
  return durable.description;
}
