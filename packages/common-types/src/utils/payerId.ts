/**
 * Who pays for a job: whose keys, quotas and usage row it runs on. That is the
 * author, except on a reroll, where it is whoever clicked. Persona, memories
 * and settings stay the author's and do not go through here.
 *
 * Takes the whole context on purpose, so a call site cannot hand it a bare id.
 */
export function payerIdOf(context: {
  userId: string;
  /** Set on a preprocessing job whose parent is a reroll. */
  payerUserId?: string;
  reroll?: { payerUserId: string };
}): string {
  if (context.reroll !== undefined) {
    // Widened: a queued payload is not guaranteed to match its type.
    const payer: string | undefined = context.reroll.payerUserId;
    if (payer === undefined || payer === '') {
      throw new Error('Reroll context is missing its payer');
    }
    return payer;
  }
  return context.payerUserId ?? context.userId;
}
