export const SIDE_CHAT_CLEANUP_RETRY_BASE_MS = 1_000;
const SIDE_CHAT_CLEANUP_RETRY_MAX_MS = 30_000;

export class SideChatCleanup {
  private readonly failedSideChatCleanupAttempts = new Map<string, number>();
  private readonly failedSideChatCleanupTimers = new Map<string, NodeJS.Timeout>();

  constructor(
    private readonly unsubscribe: (threadId: string) => Promise<void>,
    private readonly warn: (error: Error) => void,
  ) {}

  async cleanup(threadId: string): Promise<void> {
    try {
      await this.unsubscribe(threadId);
    } catch (error) {
      this.warn(new Error("Failed to confirm cleanup for an uninitialized Side Chat", { cause: error }));
      this.failedSideChatCleanupAttempts.set(threadId, 0);
      this.scheduleFailedSideChatCleanup(threadId);
    }
  }

  private scheduleFailedSideChatCleanup(threadId: string): void {
    if (this.failedSideChatCleanupTimers.has(threadId)) return;
    const attempt = this.failedSideChatCleanupAttempts.get(threadId) ?? 0;
    const delay = Math.min(SIDE_CHAT_CLEANUP_RETRY_MAX_MS, SIDE_CHAT_CLEANUP_RETRY_BASE_MS * 2 ** attempt);
    const timer = setTimeout(() => {
      this.failedSideChatCleanupTimers.delete(threadId);
      void this.retryFailedSideChatCleanup(threadId);
    }, delay);
    timer.unref();
    this.failedSideChatCleanupTimers.set(threadId, timer);
  }

  private async retryFailedSideChatCleanup(threadId: string): Promise<void> {
    if (!this.failedSideChatCleanupAttempts.has(threadId)) return;
    try {
      await this.unsubscribe(threadId);
      this.failedSideChatCleanupAttempts.delete(threadId);
    } catch (error) {
      const attempt = (this.failedSideChatCleanupAttempts.get(threadId) ?? 0) + 1;
      this.failedSideChatCleanupAttempts.set(threadId, attempt);
      this.warn(new Error("Retry failed while cleaning up an uninitialized Side Chat", { cause: error }));
      this.scheduleFailedSideChatCleanup(threadId);
    }
  }

  clear(): void {
    for (const timer of this.failedSideChatCleanupTimers.values()) clearTimeout(timer);
    this.failedSideChatCleanupTimers.clear();
    this.failedSideChatCleanupAttempts.clear();
  }
}
