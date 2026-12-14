/** FIFO counting semaphore. */
export class Semaphore {
  private active = 0;
  private readonly waiters: Array<{ resolve: (release: () => void) => void; cancelled: boolean }> =
    [];

  constructor(private readonly capacity: number) {}

  get inUse(): number {
    return this.active;
  }

  /**
   * Wait for a slot. Returns a release function (idempotent). The optional signal
   * removes the waiter from the queue if it is aborted before a slot is granted.
   */
  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(signal.reason ?? new Error("aborted"));
    if (this.active < this.capacity) {
      this.active++;
      return Promise.resolve(this.releaser());
    }
    return new Promise((resolve, reject) => {
      const waiter = { resolve, cancelled: false };
      this.waiters.push(waiter);
      signal?.addEventListener(
        "abort",
        () => {
          waiter.cancelled = true;
          reject(signal.reason ?? new Error("aborted"));
        },
        { once: true },
      );
    });
  }

  private releaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
      this.dispatch();
    };
  }

  private dispatch(): void {
    while (this.active < this.capacity && this.waiters.length) {
      const w = this.waiters.shift()!;
      if (w.cancelled) continue;
      this.active++;
      w.resolve(this.releaser());
    }
  }
}
