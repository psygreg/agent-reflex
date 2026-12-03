// Shared inference gate for every model request the plugin makes.
//
// The decision model and the embeddings model are often served by two
// processes on the same laptop. Letting independent semantic features open
// their own batches can put several large requests in flight at once and push
// the machine into swap. This gate gives the whole plugin one concurrency
// budget and lets the safety-critical decision requests go before background
// embedding work. It is configured once at plugin setup.
export type InferenceKind = "decision" | "embedding";

interface GateWaiter {
  kind: InferenceKind;
  resolve: () => void;
}

class InferenceGate {
  private concurrency = 1;
  private active = 0;
  private waiters: GateWaiter[] = [];

  configure(concurrency: number): void {
    this.concurrency = Math.max(1, Math.min(8, Math.floor(concurrency) || 1));
    this.drain();
  }

  get activeCount(): number {
    return this.active;
  }

  get concurrencyLimit(): number {
    return this.concurrency;
  }

  get waitingCount(): number {
    return this.waiters.length;
  }

  async run<T>(kind: InferenceKind, task: () => Promise<T>): Promise<T> {
    await this.acquire(kind);
    try {
      return await task();
    } finally {
      this.release();
    }
  }

  private acquire(kind: InferenceKind): Promise<void> {
    if (this.active < this.concurrency) {
      this.active++;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.waiters.push({ kind, resolve });
    });
  }

  private release(): void {
    this.active = Math.max(0, this.active - 1);
    this.drain();
  }

  // Decision checks (shell guardrail, confidence) are safety-critical and
  // short. They take the next free slot before queued embedding batches, while
  // preserving FIFO order within each kind.
  private drain(): void {
    while (this.active < this.concurrency && this.waiters.length > 0) {
      const decisionIndex = this.waiters.findIndex((waiter) => waiter.kind === "decision");
      const next = decisionIndex >= 0 ? this.waiters.splice(decisionIndex, 1)[0] : this.waiters.shift();
      if (!next) break;
      this.active++;
      next.resolve();
    }
  }
}

export const sharedInferenceGate = new InferenceGate();

export function configureInferenceGate(concurrency: number): void {
  sharedInferenceGate.configure(concurrency);
}
