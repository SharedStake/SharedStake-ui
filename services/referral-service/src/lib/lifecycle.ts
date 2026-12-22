export async function runWithCleanup(
  task: () => Promise<void>,
  cleanup: () => Promise<void>,
  onTaskError: (error: unknown) => void,
  onCleanupError: (error: unknown) => void = onTaskError
): Promise<void> {
  try {
    await task();
  } catch (error) {
    onTaskError(error);
  } finally {
    try {
      await cleanup();
    } catch (error) {
      onCleanupError(error);
    }
  }
}

export async function shutdownGracefully(
  close: (callback: (error?: Error) => void) => void,
  cleanup: () => Promise<void>,
  exit: (code: number) => void,
  onError: (message: string, error: unknown) => void
): Promise<void> {
  await new Promise<void>((resolve) => {
    try {
      close((error) => {
        if (error) onError("server close failed", error);
        resolve();
      });
    } catch (error) {
      onError("server close failed", error);
      resolve();
    }
  });

  try {
    await cleanup();
  } catch (error) {
    onError("cleanup failed", error);
  }

  exit(0);
}
