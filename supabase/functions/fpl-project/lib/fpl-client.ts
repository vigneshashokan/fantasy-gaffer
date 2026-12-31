// Kept identical in fpl-ingest/lib and fpl-project/lib: Supabase bundles each
// function separately, so they cannot share a module. fpl-ingest's
// fpl-client.test.ts runs against both copies.

export interface FetchJsonOptions {
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  retryDelayMs?: number;
}

const USER_AGENT = 'fantasy-gaffer/1.0 (https://github.com/vigneshashokan/fantasy-gaffer)';

// Who refused us, for ingestion_runs.error_message. An allowlist, so cookies and
// the like never reach the table.
const DIAGNOSTIC_HEADERS = ['server', 'via', 'x-served-by', 'x-cache', 'cf-ray', 'retry-after'];
const MAX_DETAIL_CHARS = 200;

async function describeRefusal(res: Response): Promise<string> {
  const clip = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, MAX_DETAIL_CHARS);
  const headers = DIAGNOSTIC_HEADERS
    .filter((h) => res.headers.has(h))
    .map((h) => `${h}=${res.headers.get(h)}`)
    .join(' ');
  // An unreadable body must not replace the status we came here to report.
  const body = await res.text().catch(() => '<unreadable>');
  return `[${clip(headers)}] body: ${clip(body)}`;
}

export async function fetchJson<T>(
  url: string,
  opts: FetchJsonOptions = {},
): Promise<T> {
  const fetchFn = opts.fetch ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const retryDelayMs = opts.retryDelayMs ?? 2_000;
  // One retry, as before. This change broadens WHICH failures are retried,
  // deliberately not how many times — that is a separate tuning decision.
  const MAX_RETRIES = 1;

  let refusal = '';
  const attempt = async (): Promise<Response> => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchFn(url, {
        signal: ctrl.signal,
        headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
      });
      // Read here, while the timeout still covers a body that never ends.
      if (!res.ok) {
        refusal = await describeRefusal(res);
        // A retry that succeeds leaves no ledger row, so this is its only trace.
        console.warn(`FPL ${res.status} for ${url} ${refusal}`);
      }
      return res;
    } finally {
      clearTimeout(timer);
    }
  };

  // Retries covered 5xx only, so a timeout, a dropped connection or a 429
  // failed the whole run outright even though all three are transient. Those
  // now back off too; other 4xx stay terminal, because retrying them changes
  // nothing (#177). 403 is the exception: FPL needs no credentials, so it is not
  // an auth failure. It hits ~1% of runs and the next run gets through.
  const retriable = (status: number) => status >= 500 || status === 429 || status === 403;
  let res: Response | null = null;
  let lastErr: unknown = null;
  for (let i = 0; i <= MAX_RETRIES; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, retryDelayMs * i));
    try {
      res = await attempt();
      lastErr = null;
      if (!retriable(res.status)) break;
    } catch (err) {
      // AbortError (our timeout) and network faults land here.
      lastErr = err;
      res = null;
    }
  }
  if (lastErr) throw lastErr;
  if (!res || !res.ok) {
    throw new Error(
      `FPL fetch failed: ${res ? `${res.status} ${res.statusText}` : 'no response'} for ${url} ${refusal}`,
    );
  }
  return (await res.json()) as T;
}
