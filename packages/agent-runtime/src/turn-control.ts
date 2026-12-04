export interface TurnLimits {
  readonly timeoutMs: number;
  readonly maxRounds: number;
  readonly maxToolCalls: number;
  readonly maxToolOutputBytes: number;
  readonly maxRetries: number;
}

type Interruption =
  | { readonly status: "cancelled" }
  | { readonly status: "incomplete"; readonly reason: "timeout" };

export interface TurnControl {
  readonly signal: AbortSignal;
  interruption(): Interruption | undefined;
  abort(): void;
  dispose(): void;
}

// A larger delay overflows the runtime timer.
const MAX_TIMER_MS = 2_147_483_647;

export function isNonnegativeSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

export function validTurnLimits(limits: TurnLimits): boolean {
  return (
    Number.isSafeInteger(limits.timeoutMs) &&
    limits.timeoutMs > 0 &&
    limits.timeoutMs <= MAX_TIMER_MS &&
    Number.isSafeInteger(limits.maxRounds) &&
    limits.maxRounds > 0 &&
    isNonnegativeSafeInteger(limits.maxToolCalls) &&
    isNonnegativeSafeInteger(limits.maxToolOutputBytes) &&
    isNonnegativeSafeInteger(limits.maxRetries)
  );
}

export function startTurnControl(
  timeoutMs: number,
  hostSignal?: AbortSignal,
): TurnControl {
  const controller = new AbortController();
  const deadline = performance.now() + timeoutMs;
  const timer = setTimeout(() => controller.abort("timeout"), timeoutMs);
  return {
    signal: hostSignal
      ? AbortSignal.any([hostSignal, controller.signal])
      : controller.signal,
    interruption() {
      if (hostSignal?.aborted) {
        return { status: "cancelled" };
      }
      if (
        controller.signal.reason === "timeout" ||
        performance.now() >= deadline
      ) {
        controller.abort("timeout");
        return { status: "incomplete", reason: "timeout" };
      }
      return undefined;
    },
    abort: () => controller.abort(),
    dispose: () => clearTimeout(timer),
  };
}

export function awaitWithAbort<T>(
  pending: T | PromiseLike<T>,
  signal: AbortSignal,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = (): void => reject(new Error("Turn interrupted."));
    if (signal.aborted) {
      abort();
    } else {
      signal.addEventListener("abort", abort, { once: true });
    }

    void Promise.resolve(pending).then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(
          error instanceof Error
            ? error
            : new Error("Operation failed.", { cause: error }),
        );
      },
    );
  });
}

export async function* interruptibleEvents<T>(
  events: AsyncIterable<T>,
  signal: AbortSignal,
): AsyncIterable<T> {
  const iterator = events[Symbol.asyncIterator]();
  let exhausted = false;
  let readFailed = false;
  try {
    while (!signal.aborted) {
      const next = await awaitWithAbort(iterator.next(), signal);
      if (next.done) {
        exhausted = true;
        return;
      }
      yield next.value;
    }
  } catch (error) {
    readFailed = true;
    throw error;
  } finally {
    if (!exhausted && iterator.return) {
      await awaitWithAbort(
        Promise.resolve().then(() => iterator.return?.()),
        signal,
      ).catch((error: unknown) => {
        // Keep the original read failure, or let an aborted adapter finish unwinding.
        if (!signal.aborted && !readFailed) {
          throw error;
        }
      });
    }
  }
}

export async function waitBeforeRetry(
  delayMs: number,
  signal: AbortSignal,
): Promise<void> {
  if (delayMs === 0 || signal.aborted) {
    return;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await awaitWithAbort(
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.min(delayMs, MAX_TIMER_MS));
      }),
      signal,
    );
  } catch (error) {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- awaitWithAbort throws on abort; .aborted can be true in this catch
    if (!signal.aborted) {
      throw error;
    }
  } finally {
    clearTimeout(timer);
  }
}
