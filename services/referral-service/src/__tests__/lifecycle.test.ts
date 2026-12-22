import { describe, it, expect, vi } from 'vitest';
import { runWithCleanup, shutdownGracefully } from '../lib/lifecycle.js';

describe('lifecycle helpers', () => {
  it('catches task and cleanup rejection instead of leaking unhandled rejections', async () => {
    const onTaskError = vi.fn();
    const onCleanupError = vi.fn();
    const cleanup = vi.fn(async () => {
      throw new Error('cleanup failed');
    });

    await expect(
      runWithCleanup(
        async () => {
          throw new Error('task failed');
        },
        cleanup,
        onTaskError,
        onCleanupError
      )
    ).resolves.toBeUndefined();

    expect(onTaskError).toHaveBeenCalledTimes(1);
    expect(onCleanupError).toHaveBeenCalledTimes(1);
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('exits cleanly even when database disconnect rejects during shutdown', async () => {
    const onError = vi.fn();
    const exit = vi.fn();

    await expect(
      shutdownGracefully(
        callback => callback(),
        async () => {
          throw new Error('disconnect failed');
        },
        exit,
        onError
      )
    ).resolves.toBeUndefined();

    expect(onError).toHaveBeenCalledWith('cleanup failed', expect.any(Error));
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('reports server close errors and still resolves', async () => {
    const onError = vi.fn();
    const exit = vi.fn();

    await shutdownGracefully(
      callback => callback(new Error('close failed')),
      async () => undefined,
      exit,
      onError
    );

    expect(onError).toHaveBeenCalledWith('server close failed', expect.any(Error));
    expect(exit).toHaveBeenCalledWith(0);
  });
});
