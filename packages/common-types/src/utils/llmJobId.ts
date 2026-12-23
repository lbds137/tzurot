/**
 * LLM generation job ids
 *
 * An LLM generation job's BullMQ id is its request id behind the
 * `JOB_PREFIXES.LLM_GENERATION` prefix. The gateway derives the id when it
 * enqueues the job; bot-client reverses it when it builds a synthetic failure
 * result, so the result's `requestId` is the one ai-worker stores the
 * diagnostic row under. Both directions live here so they cannot drift.
 */

import { JOB_PREFIXES } from '../constants/queue.js';

/**
 * Derive the LLM generation job id for a request id.
 *
 * The dedup reservation is written before the chain is built, so the route needs
 * the same derivation `createJobChain` uses — one source of truth keeps the two
 * call sites from drifting.
 */
export function llmJobIdFor(requestId: string): string {
  return `${JOB_PREFIXES.LLM_GENERATION}${requestId}`;
}

/**
 * Inverse of `llmJobIdFor`: strips ONE leading `JOB_PREFIXES.LLM_GENERATION`.
 * An id without the prefix comes back unchanged.
 */
export function requestIdFromLlmJobId(jobId: string): string {
  const prefix = JOB_PREFIXES.LLM_GENERATION;
  return jobId.startsWith(prefix) ? jobId.slice(prefix.length) : jobId;
}
