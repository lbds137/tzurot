/** Discord's epoch (the first moment of 2015, UTC) in Unix milliseconds. */
const DISCORD_EPOCH_MS = 1_420_070_400_000n;

/** The low bits of a snowflake that are not its timestamp. */
const SNOWFLAKE_TIME_SHIFT = 22n;

/**
 * When Discord created the message (or other object) with this id, in Unix
 * milliseconds. discord.js has this too, but only bot-client depends on it.
 */
export function snowflakeToMs(snowflake: bigint): number {
  return Number((snowflake >> SNOWFLAKE_TIME_SHIFT) + DISCORD_EPOCH_MS);
}
