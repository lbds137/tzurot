import { describe, it, expect, vi } from 'vitest';
import { runWithFakeTimers } from './fakeTimers.js';

// Delays are named constants: every timer below runs under runWithFakeTimers,
// so none of them waits in real time.
const LONG_DELAY_MS = 5000;
const SHORT_DELAY_MS = 100;

describe('runWithFakeTimers', () => {
  it('resolves with the value of a promise that settles only after a timer, without real delay', async () => {
    const realStart = Date.now();

    const result = await runWithFakeTimers(
      () => new Promise<string>(resolve => setTimeout(() => resolve('done'), LONG_DELAY_MS))
    );

    expect(result).toBe('done');
    expect(Date.now() - realStart).toBeLessThan(LONG_DELAY_MS - 1000);
  });

  it('propagates a rejection raised inside a timer', async () => {
    await expect(
      runWithFakeTimers(
        () =>
          new Promise<string>((_resolve, reject) =>
            setTimeout(() => reject(new Error('timer failure')), LONG_DELAY_MS)
          )
      )
    ).rejects.toThrow('timer failure');
  });

  it('restores real timers after the resolve path', async () => {
    await runWithFakeTimers(
      () => new Promise<void>(resolve => setTimeout(() => resolve(), SHORT_DELAY_MS))
    );

    expect(vi.isFakeTimers()).toBe(false);
  });

  it('restores real timers after the reject path', async () => {
    await expect(
      runWithFakeTimers(
        () =>
          new Promise<void>((_resolve, reject) =>
            setTimeout(() => reject(new Error('boom')), SHORT_DELAY_MS)
          )
      )
    ).rejects.toThrow('boom');

    expect(vi.isFakeTimers()).toBe(false);
  });

  it('leaves fake timers active when the caller was already on fake timers', async () => {
    vi.useFakeTimers();
    try {
      const result = await runWithFakeTimers(
        () => new Promise<string>(resolve => setTimeout(() => resolve('nested'), SHORT_DELAY_MS))
      );

      expect(result).toBe('nested');
      expect(vi.isFakeTimers()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('propagates a synchronous throw from start and restores real timers', async () => {
    await expect(
      runWithFakeTimers((): Promise<void> => {
        throw new Error('sync failure');
      })
    ).rejects.toThrow('sync failure');

    expect(vi.isFakeTimers()).toBe(false);
  });
});
