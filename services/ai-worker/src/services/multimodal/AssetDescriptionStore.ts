/**
 * AssetDescriptionStore — the tier-3 durable home for vision descriptions of
 * shared Discord assets (stickers AND custom emoji), backed by the
 * `discord_asset_descriptions` table.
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
 * Tier-aware write contract: `store` creates the row, and on a unique-violation
 * (P2002) replaces it only when the incoming tier is at least the row's tier.
 * Equal-tier writes replace, matching the higher-or-equal promotion rule of the
 * Redis canonical cache (`shouldPromoteCanonical`); unlike that cache, age never
 * lets a lower tier in. Lower-tier writes never replace, because a downgrade of
 * a shared permanent row is what the sync exclusion of this table also guards
 * against (sync is newer-wins and tier-blind). The table carries no
 * `updatedAt`: it is not synced, and nothing reads a modification time.
 *
 * Replacement needs a describe that actually reaches `store`. Describes re-run
 * for higher-tier callers (a below-tier row is a miss to the gates, except when
 * the caller's model has a cached failure — then the row serves instead of the
 * failure answer; a `skipCache` caller bypasses the gates entirely and always
 * describes; both pinned in `visionDescribeGates.test.ts`). Callers at or below
 * the row's tier are otherwise answered from the row and never re-describe, so
 * within a tier the first description stands.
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
import { createLogger } from '@tzurot/common-types/utils/logger';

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
  /** When the row was first created; a later replacement does not change it. */
  createdAt: Date;
}

/**
 * Input for `store` — the fields a fresh describe contributes. `tier` decides
 * whether they may replace an existing row.
 */
export interface StoreAssetDescriptionInput {
  snowflake: string;
  kind: 'sticker' | 'emoji';
  name: string;
  description: string;
  model: string;
  tier: number;
}

/**
 * The durable-row kind for an attachment: `'emoji'` for a synthetic emoji
 * attachment, `'sticker'` for a sticker, `undefined` when the attachment is
 * neither and stays outside the durable layer. The ONE discriminator for the
 * write-through (`VisionProcessor`) and the describe gates' durable read —
 * both import it from here so the two conditionals cannot drift. `isEmoji`
 * wins over `isSticker` on purpose: the two flags never co-occur, and a fixed
 * precedence keeps the classification deterministic if a future mint ever
 * sets both.
 */
export function assetKind(attachment: {
  isSticker?: boolean;
  isEmoji?: boolean;
}): 'sticker' | 'emoji' | undefined {
  if (attachment.isEmoji === true) {
    return 'emoji';
  }
  if (attachment.isSticker === true) {
    return 'sticker';
  }
  return undefined;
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
   * The durable rows for several assets at once, keyed lookup by primary key.
   * `ids` arrive already validated (the emoji-ref extractor vets the snowflake
   * shape); the caller bounds the batch (the legend hook passes at most the
   * prompt window's distinct refs). A Prisma failure degrades to `[]` — the
   * caller renders no legend and proceeds as if the durable layer had never
   * heard of any of these assets.
   */
  async getManyBySnowflakes(ids: string[]): Promise<AssetDescriptionRow[]> {
    if (ids.length === 0) {
      return [];
    }
    try {
      return await this.prisma.discordAssetDescription.findMany({
        where: { snowflake: { in: ids } },
        // The in-list is already the bound (at most one row per id); `take`
        // states it explicitly so the query carries the repo's bounded-findMany
        // shape.
        take: ids.length,
      });
    } catch (error) {
      logger.warn(
        { err: error, snowflakeCount: ids.length },
        'Durable asset-description batch read failed — proceeding without the durable copies'
      );
      return [];
    }
  }

  /**
   * Write the durable row for a shared asset: create it, or, if one exists
   * (P2002 on the `snowflake` PK), replace its name, description, model and
   * tier when the incoming tier is at least the row's. The tier test lives in
   * the `where` clause, so the comparison and the write are one statement. Any
   * other Prisma failure, on either statement, logs a WARN and skips the write.
   */
  async store(input: StoreAssetDescriptionInput): Promise<void> {
    const identity = { snowflake: input.snowflake, kind: input.kind };
    const warnSkipped = (error: unknown): void => {
      logger.warn(
        { err: error, ...identity },
        'Durable asset-description write failed — durable copy skipped'
      );
    };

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
      return;
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') {
        warnSkipped(error);
        return;
      }
    }

    try {
      const result = await this.prisma.discordAssetDescription.updateMany({
        where: { snowflake: input.snowflake, tier: { lte: input.tier } },
        data: {
          name: input.name,
          description: input.description,
          model: input.model,
          tier: input.tier,
        },
      });
      if (result.count === 0) {
        logger.debug(
          identity,
          'Durable asset-description row kept — its tier exceeds the incoming tier'
        );
      }
    } catch (error) {
      warnSkipped(error);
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
