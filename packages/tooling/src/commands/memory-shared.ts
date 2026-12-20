/**
 * Shared CLI option constants and integer flag parser for `memory:*` commands.
 */

import { parseIntFlag } from '../utils/cli-args.js';

export const ENV_OPTION = '--env <env>';
export const ENV_OPTION_DESC = 'Environment: local, dev, or prod';
export const ENV_OPTION_DEFAULT = { default: 'dev' } as const;
export const OUT_OPTION = '--out <dir>';

/**
 * Parse an optional positive-integer CLI flag. Returns the number, or
 * `undefined` when the flag is absent so the caller's default still applies;
 * throws a `UsageError` when the flag is present but not a positive integer.
 *
 * Exists to name the `{ min: 1 }` range every numeric flag in the memory
 * command registrars shares, over the shared `parseIntFlag`.
 */
export function parsePositiveIntOption(
  raw: string | number | undefined,
  flag: string
): number | undefined {
  return parseIntFlag(raw, flag, { min: 1 });
}
