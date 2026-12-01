import { useCallback, useMemo } from 'react';
import { useScheduler } from '@/context/SchedulerContext';
import { listWorkers } from '@/lib/api';
import { useAsyncData } from '@/lib/useAsyncData';
import { Worker } from '@/types/scheduler';

const NO_WORKERS: Worker[] = [];

/** Best human name for a worker: its `host`, else the host of its log URL, else "worker <id>". */
export function workerName(w: Worker): string {
  if (w.host) return w.host;
  try {
    if (w.log_url) return new URL(w.log_url).hostname;
  } catch {
    /* not a URL */
  }
  return `worker ${w.id}`;
}

/**
 * Loads the worker list (asynchronously, once settings are ready) and maps the node numbers used in
 * assignments to worker names. `nameOf` returns null while loading or when the node is unknown, so
 * callers can fall back to the plain number.
 */
export function useWorkers(enabled = true) {
  const { cfg, ready } = useScheduler();
  const fetcher = useCallback((signal: AbortSignal) => listWorkers(cfg, { signal }), [cfg]);
  const { data, state, error, reload } = useAsyncData(fetcher, ready && enabled, NO_WORKERS);

  const names = useMemo(() => {
    const m = new Map<number, string>();
    for (const w of data) m.set(w.id_int, workerName(w));
    return m;
  }, [data]);

  const nameOf = useCallback((node: number | null | undefined) => names.get(node as number) ?? null, [names]);

  return { workers: data, state, error, reload, nameOf };
}
