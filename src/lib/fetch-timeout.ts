/**
 * fetch met harde timeout — voorkomt oneindige laadschermen als Supabase/API hangt.
 */

export class FetchTimeoutError extends Error {
  constructor(ms: number) {
    super(`Verzoek duurde langer dan ${Math.round(ms / 1000)}s.`);
    this.name = "FetchTimeoutError";
  }
}

export async function fetchWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit & { timeoutMs?: number } = {}
): Promise<Response> {
  const { timeoutMs = 20_000, ...rest } = init;
  const ctrl = new AbortController();
  const userSignal = rest.signal;
  const onAbort = () => ctrl.abort();
  if (userSignal) {
    if (userSignal.aborted) ctrl.abort();
    else userSignal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(input, { ...rest, signal: ctrl.signal });
  } catch (e) {
    if (ctrl.signal.aborted && !userSignal?.aborted) {
      throw new FetchTimeoutError(timeoutMs);
    }
    throw e;
  } finally {
    clearTimeout(timer);
    userSignal?.removeEventListener("abort", onAbort);
  }
}

export async function fetchJsonWithTimeout<T = unknown>(
  input: RequestInfo | URL,
  init: RequestInit & { timeoutMs?: number } = {}
): Promise<{ ok: boolean; status: number; data: T }> {
  const res = await fetchWithTimeout(input, init);
  let data = {} as T;
  try {
    data = (await res.json()) as T;
  } catch {
    /* non-json */
  }
  return { ok: res.ok, status: res.status, data };
}

/** Server-side: laat een promise niet langer hangen dan ms (fail-open). */
export async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  fallback: T,
  label?: string
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => {
          if (label) {
            console.warn(`[withTimeout] ${label} exceeded ${ms}ms — using fallback`);
          }
          resolve(fallback);
        }, ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
