/**
 * Run a TTS fetch + body read under a bounded timeout while preserving
 * caller-supplied AbortSignal cancellation. The timer is always cleared
 * in `finally` after body reading settles.
 */
export async function runWithFetchTimeout<T>(
  timeoutMs: number,
  externalSignal: AbortSignal | undefined,
  timeoutLabel: string,
  executor: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  if (externalSignal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }

  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason);
  };
  if (externalSignal) {
    externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }

  const timerId = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    return await executor(controller.signal);
  } catch (err) {
    if (timedOut) {
      throw new Error(
        `${timeoutLabel} timed out after ${Math.round(timeoutMs / 1000)}s`
      );
    }
    throw err;
  } finally {
    clearTimeout(timerId);
    if (externalSignal) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }
}
