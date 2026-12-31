import { assert, assertEquals, assertRejects } from '@std/assert';
import { fetchJson } from '../lib/fpl-client.ts';
import { fetchJson as projectFetchJson } from '../../fpl-project/lib/fpl-client.ts';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

Deno.test('fetchJson returns parsed JSON on 200', async () => {
  const stubFetch: typeof fetch = () => Promise.resolve(jsonResponse({ ok: true }));
  const body = await fetchJson<{ ok: boolean }>('https://example.com/data', {
    fetch: stubFetch,
  });
  assertEquals(body.ok, true);
});

Deno.test('fetchJson retries once on 500 then succeeds', async () => {
  let calls = 0;
  const stubFetch: typeof fetch = () => {
    calls++;
    return Promise.resolve(
      calls === 1 ? jsonResponse({}, 500) : jsonResponse({ ok: true }, 200),
    );
  };
  const body = await fetchJson<{ ok: boolean }>('https://example.com/data', {
    fetch: stubFetch,
    retryDelayMs: 0,
  });
  assertEquals(calls, 2);
  assertEquals(body.ok, true);
});

Deno.test('fetchJson throws after two 5xx attempts', async () => {
  let calls = 0;
  const stubFetch: typeof fetch = () => {
    calls++;
    return Promise.resolve(jsonResponse({}, 503));
  };
  await assertRejects(
    () => fetchJson('https://example.com/data', { fetch: stubFetch, retryDelayMs: 0 }),
    Error,
    'FPL fetch failed: 503',
  );
  assertEquals(calls, 2);
});

Deno.test('fetchJson does NOT retry 4xx errors', async () => {
  let calls = 0;
  const stubFetch: typeof fetch = () => {
    calls++;
    return Promise.resolve(jsonResponse({ err: 'nope' }, 404));
  };
  await assertRejects(
    () => fetchJson('https://example.com/data', { fetch: stubFetch, retryDelayMs: 0 }),
    Error,
    'FPL fetch failed: 404',
  );
  assertEquals(calls, 1);
});

Deno.test('fetchJson aborts when timeout exceeded', async () => {
  const stubFetch: typeof fetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        reject(new DOMException('aborted', 'AbortError'));
      });
    });
  let threw = false;
  try {
    await fetchJson('https://example.com/data', {
      fetch: stubFetch,
      timeoutMs: 10,
      retryDelayMs: 0,
    });
  } catch (e) {
    threw = true;
    assert(e instanceof Error);
  }
  assertEquals(threw, true);
});

// Supabase bundles each function separately, so fpl-project carries its own copy
// of fetchJson. It had drifted (no timeout or 429 retry), so both copies are held
// to the same behaviour here.
for (
  const [name, fetchFn] of [['fpl-ingest', fetchJson], ['fpl-project', projectFetchJson]] as const
) {
  for (const status of [403, 429]) {
    Deno.test(`${name}: fetchJson retries once on ${status} then succeeds`, async () => {
      let calls = 0;
      const stubFetch: typeof fetch = () => {
        calls++;
        return Promise.resolve(calls === 1 ? jsonResponse({}, status) : jsonResponse({ ok: true }));
      };
      const body = await fetchFn<{ ok: boolean }>('https://example.com/data', {
        fetch: stubFetch,
        retryDelayMs: 0,
      });
      assertEquals(calls, 2);
      assertEquals(body.ok, true);
    });
  }

  Deno.test(`${name}: fetchJson retries a network fault`, async () => {
    let calls = 0;
    const stubFetch: typeof fetch = () => {
      calls++;
      return calls === 1
        ? Promise.reject(new TypeError('connection reset'))
        : Promise.resolve(jsonResponse({ ok: true }));
    };
    const body = await fetchFn<{ ok: boolean }>('https://example.com/data', {
      fetch: stubFetch,
      retryDelayMs: 0,
    });
    assertEquals(calls, 2);
    assertEquals(body.ok, true);
  });

  Deno.test(`${name}: a refusal reports who refused it, with the body bounded`, async () => {
    let calls = 0;
    const stubFetch: typeof fetch = () => {
      calls++;
      return Promise.resolve(
        new Response('<html>\n  <h1>Access   denied</h1>' + 'x'.repeat(5000), {
          status: 403,
          statusText: 'Forbidden',
          headers: { server: 'edge-waf', 'x-served-by': 'cache-iad-1', 'set-cookie': 'session=abc' },
        }),
      );
    };
    const err = await assertRejects(
      () => fetchFn('https://example.com/data', { fetch: stubFetch, retryDelayMs: 0 }),
      Error,
      'FPL fetch failed: 403 Forbidden for https://example.com/data',
    );
    assertEquals(calls, 2);
    assert(err.message.includes('server=edge-waf'));
    assert(err.message.includes('x-served-by=cache-iad-1'));
    assert(err.message.includes('<h1>Access denied</h1>'));
    assert(!err.message.includes('session=abc'));
    // ingestion_runs.error_message is cut at 2000 chars, stack trace included.
    assert(err.message.length < 1000);
  });

  Deno.test(`${name}: an unreadable refusal body does not hide the status`, async () => {
    const stubFetch: typeof fetch = () =>
      Promise.resolve(
        new Response(new ReadableStream({ start: (c) => c.error(new Error('reset')) }), {
          status: 403,
        }),
      );
    await assertRejects(
      () => fetchFn('https://example.com/data', { fetch: stubFetch, retryDelayMs: 0 }),
      Error,
      'FPL fetch failed: 403',
    );
  });
}
