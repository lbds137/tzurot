/**
 * @tzurot/eslint-plugin
 *
 * Custom ESLint rules for Tzurot v3 codebase.
 *
 * Usage in eslint.config.js:
 *   import tzurotPlugin from '@tzurot/tooling/eslint';
 *   // OR for direct import during development:
 *   import tzurotPlugin from './packages/tooling/src/eslint/index.js';
 *
 *   export default [
 *     {
 *       plugins: { '@tzurot': tzurotPlugin },
 *       rules: {
 *         '@tzurot/no-singleton-export': 'error',
 *       },
 *     },
 *   ];
 */

import noSingletonExport from './no-singleton-export.js';
import componentHandlerAckFirst from './component-handler-ack-first.js';
import noDiscordBuildersInCommands from './no-discord-builders-in-commands.js';
import buttonOrderDangerLast from './button-order-danger-last.js';
import noRawContentLiterals from './no-raw-content-literals.js';
import noRawEntityGlyphs from './no-raw-entity-glyphs.js';
import noRawCustomIdSplit from './no-raw-custom-id-split.js';
import noRawDiscordTimestamp from './no-raw-discord-timestamp.js';
import noInlineBulletSeparator from './no-inline-bullet-separator.js';
import noRawDeferUpdate from './no-raw-defer-update.js';
import noRegexTagStrip from './no-regex-tag-strip.js';
import noRawLogContent from './no-raw-log-content.js';
import noMessageMetadataRmw from './no-message-metadata-rmw.js';
import noDirectMemoryRetire from './no-direct-memory-retire.js';
import { noTierFlagBranching } from './no-tier-flag-branching.js';

const plugin = {
  meta: {
    name: '@tzurot/eslint-plugin',
    version: '1.0.0',
  },
  rules: {
    'no-singleton-export': noSingletonExport,
    'component-handler-ack-first': componentHandlerAckFirst,
    'no-discord-builders-in-commands': noDiscordBuildersInCommands,
    'button-order-danger-last': buttonOrderDangerLast,
    'no-raw-content-literals': noRawContentLiterals,
    'no-raw-entity-glyphs': noRawEntityGlyphs,
    'no-raw-custom-id-split': noRawCustomIdSplit,
    'no-raw-discord-timestamp': noRawDiscordTimestamp,
    'no-inline-bullet-separator': noInlineBulletSeparator,
    'no-raw-defer-update': noRawDeferUpdate,
    'no-regex-tag-strip': noRegexTagStrip,
    'no-raw-log-content': noRawLogContent,
    'no-message-metadata-rmw': noMessageMetadataRmw,
    'no-direct-memory-retire': noDirectMemoryRetire,
    'no-tier-flag-branching': noTierFlagBranching,
  },
};

export default plugin;
