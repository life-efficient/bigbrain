import { useEffect, useState } from 'react';

// Each route owns its request. A change of identity or filter invalidates
// pending responses immediately, including during the render before cleanup.
export function useDashboardResource(url, fetchJson, seed = null) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState(null);
  useEffect(() => {
    if (!url) {
      setResult(null);
      return undefined;
    }
    const controller = new AbortController();
    const { signal } = controller;
    fetchJson(url, { signal, cache: 'no-store' }).then(
      data => { if (!signal.aborted) setResult({ url, attempt, data }); },
      error => { if (!signal.aborted) setResult({ url, attempt, error: error.message || String(error) }); },
    );
    return () => controller.abort();
  }, [url, fetchJson, attempt]);

  const current = result?.url === url && result?.attempt === attempt ? result : null;
  return {
    data: url ? current?.data : seed,
    error: current?.error,
    loading: Boolean(url && !current),
    retry: () => setAttempt(value => value + 1),
    replace: data => setResult({ url, attempt, data }),
  };
}
