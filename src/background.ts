/**
 * Work that runs after the HTTP response has gone out, e.g. replying to a
 * message after Telegram already has its 200.
 *
 * Tasks are tracked so tests can wait for them (drain) instead of sleeping,
 * and so the server can finish them before shutting down.
 */
export class BackgroundTasks {
  private readonly pending = new Set<Promise<void>>();

  run(label: string, task: () => Promise<void>): void {
    const promise = task()
      .catch((err: unknown) => {
        console.error(`[background] ${label} failed:`, err);
      })
      .finally(() => {
        this.pending.delete(promise);
      });
    this.pending.add(promise);
  }

  /** Resolves once every task, including ones started meanwhile, has finished. */
  async drain(): Promise<void> {
    while (this.pending.size > 0) {
      await Promise.all(this.pending);
    }
  }
}
