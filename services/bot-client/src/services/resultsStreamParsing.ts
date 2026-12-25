/**
 * Pure parsing helpers for Redis Stream (`XREADGROUP`) replies consumed by
 * `ResultsListener`.
 */

export type StreamEntry = [messageId: string, fields: unknown];

export function extractStreamEntries(messages: unknown): StreamEntry[] {
  if (!Array.isArray(messages)) {
    return [];
  }

  const entries: StreamEntry[] = [];
  for (const streamResult of messages) {
    if (!Array.isArray(streamResult) || !Array.isArray(streamResult[1])) {
      continue;
    }
    for (const entry of streamResult[1]) {
      if (Array.isArray(entry) && typeof entry[0] === 'string') {
        entries.push([entry[0], entry[1]]);
      }
    }
  }
  return entries;
}

export function parseFieldPairs(fields: unknown[]): Record<string, string | undefined> {
  const messageObj: Record<string, string | undefined> = {};
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const key = fields[i];
    const value = fields[i + 1];
    if (typeof key === 'string' && typeof value === 'string') {
      messageObj[key] = value;
    }
  }
  return messageObj;
}
