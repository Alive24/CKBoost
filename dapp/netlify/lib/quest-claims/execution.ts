import { QuestClaimError } from "./errors";

// Leave time for cold starts and returning the response before Netlify's cutoff.
export const REQUEST_BUDGET_MS = 22_000;

type Timing = { calls: number; totalMs: number; maxMs: number };

export class ClaimExecution {
  private readonly started = performance.now();
  private readonly controller = new AbortController();
  private readonly timings: Record<string, Timing> = {};
  private readonly active = new Map<symbol, { name: string; start: number }>();
  private readonly timeout = new QuestClaimError(
    "issuer_timeout",
    503,
    "Portable claim processing timed out. Retry the existing claim.",
    60,
  );

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  check(): void {
    if (performance.now() - this.started >= REQUEST_BUDGET_MS) {
      this.controller.abort(this.timeout);
    }
    this.signal.throwIfAborted();
  }

  async measure<T>(name: string, work: () => Promise<T>): Promise<T> {
    this.check();
    const key = Symbol();
    const start = performance.now();
    this.active.set(key, { name, start });
    try {
      const result = await work();
      this.check();
      return result;
    } finally {
      this.active.delete(key);
      const elapsed = Math.round(performance.now() - start);
      const timing = (this.timings[name] ??= {
        calls: 0,
        totalMs: 0,
        maxMs: 0,
      });
      timing.calls++;
      timing.totalMs += elapsed;
      timing.maxMs = Math.max(timing.maxMs, elapsed);
    }
  }

  async run<T>(work: () => Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(this.timeout);
        this.controller.abort(this.timeout);
      }, REQUEST_BUDGET_MS);
    });
    try {
      const result = await Promise.race([work(), deadline]);
      this.check();
      return result;
    } catch (error) {
      if (this.signal.reason === this.timeout) throw this.timeout;
      throw error;
    } finally {
      clearTimeout(timer);
      this.controller.abort();
      const now = performance.now();
      console.info("[vellum-quest-claim]", "quest_claim_timings", {
        elapsedMs: Math.round(now - this.started),
        timedOut: this.signal.reason === this.timeout,
        stages: this.timings,
        pending: Array.from(this.active.values(), ({ name, start }) => ({
          name,
          elapsedMs: Math.round(now - start),
        })),
      });
    }
  }
}
