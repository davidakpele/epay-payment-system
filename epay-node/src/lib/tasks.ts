/**
 * Port of AsyncConfig (com.epay.common.config.async).
 *
 * Spring's thread-pool executors become bounded async queues here:
 *   - taskExecutor:          concurrency 20,  queue 200  (default, notifications etc.)
 *   - liquidityTaskExecutor: concurrency 5,  queue 50   (liquidity events)
 *   - cacheExecutor:         concurrency 10, queue 100  (cache refresh)
 *
 * Fire-and-forget callers use `runAsync(fn)` instead of `void fn()` so the
 * queue bounds apply. On Vercel, background work must finish within the
 * function invocation, so overflows reject fast rather than queue forever.
 */

interface TaskQueue {
  run<T>(fn: () => Promise<T>): Promise<T>;
  stats(): { name: string; inFlight: number; queued: number; completed: number; rejected: number };
}

function createQueue(name: string, concurrency: number, queueCapacity: number): TaskQueue {
  let inFlight = 0;
  let queued = 0;
  let completed = 0;
  let rejected = 0;
  const waiting: Array<{ fn: () => Promise<unknown>; resolve: (v: unknown) => void; reject: (e: unknown) => void }> = [];

  function drain() {
    while (inFlight < concurrency && waiting.length > 0) {
      const job = waiting.shift()!;
      queued--;
      inFlight++;
      job.fn()
        .then((v) => job.resolve(v))
        .catch((e) => job.reject(e))
        .finally(() => {
          inFlight--;
          completed++;
          drain();
        });
    }
  }

  return {
    async run<T>(fn: () => Promise<T>): Promise<T> {
      if (inFlight >= concurrency && waiting.length >= queueCapacity) {
        rejected++;
        throw new Error(`Task queue "${name}" is saturated`);
      }
      return new Promise<T>((resolve, reject) => {
        waiting.push({ fn, resolve: resolve as (v: unknown) => void, reject });
        queued++;
        drain();
      });
    },
    stats: () => ({ name, inFlight, queued: waiting.length, completed, rejected }),
  };
}

export const taskExecutor = createQueue('taskExecutor', 20, 200);
export const cacheExecutor = createQueue('cacheExecutor', 10, 100);
export const liquidityTaskExecutor = createQueue('liquidityTaskExecutor', 5, 50);

/**
 * Fire-and-forget: run on the default executor, swallow (but log) errors —
 * the Node equivalent of `CompletableFuture.runAsync(...).exceptionally(log)`.
 */
export function runAsync(fn: () => Promise<unknown>): void {
  taskExecutor
    .run(fn)
    .catch((e) => console.error('[runAsync]', (e as Error).message));
}
