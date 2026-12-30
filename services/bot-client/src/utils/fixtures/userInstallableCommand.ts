/**
 * User-installable command fixture for deployCommands.test.ts.
 *
 * Uses a real ContextMenuCommandBuilder via defineContextMenuCommand with
 * `userInstallable: true` so deployCommands' global vs. guild serialization
 * behavior is tested against genuine discord.js builder output.
 */

import { ApplicationCommandType, ContextMenuCommandBuilder } from 'discord.js';
import { defineContextMenuCommand } from '../defineCommand.js';

export default defineContextMenuCommand({
  data: new ContextMenuCommandBuilder()
    .setName('Fixture User Install')
    .setType(ApplicationCommandType.Message),
  userInstallable: true,
  execute: (): Promise<void> => Promise.resolve(),
});
