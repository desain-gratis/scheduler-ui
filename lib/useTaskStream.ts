import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ApiConfig,
  aggregationQuery,
  apiUrl,
  describeError,
  isAbortError,
} from '@/lib/api';
import { streamLines } from '@/lib/logStream';
import { LoadState } from '@/lib/useAsyncData';
import { AggregationParams, TaskExecution } from '@/types/scheduler';

function parseTask(line: string): TaskExecution | null {
  try {
    const o = JSON.parse(line);
    // A task per line; tolerate a { success: <task> } wrapper.
    const t = o && typeof o.id === 'string' ? o : o?.success;
    return t && typeof t.id === 'string' ? (t as TaskExecution) : null;
  } catch {
    return null;
  }
}

/**
 * GET /task/v1 — task executions as newline-delimited JSON, with the same filters as
 * /task/daily and /task/hourly (timezone, start_date, end_date, execution_status,
 * assigned_node, queue_id, …). Every batch of tasks is handed to `onTasks` as it arrives.
 */
export async function streamTaskExecutions(
  cfg: ApiConfig,
  params: AggregationParams,
  signal: AbortSignal,
  onTasks: (tasks: TaskExecution[]) => void,
): Promise<void> {
  const url = apiUrl(cfg, '/task/v1', aggregationQuery(params));
  await streamLines(cfg, url, signal, {
    onOpen: () => {},
    onLines: (lines) => {
      const batch: TaskExecution[] = [];
      for (const l of lines) {
        const t = parseTask(l);
        if (t) batch.push(t);
      }
      if (batch.length) onTasks(batch);
    },
  });
}

interface Result {
  key: string;
  data: TaskExecution[];
  state: LoadState;
  error: string;
}

/**
 * Loads task executions from the streaming endpoint and exposes them while they arrive.
 *
 * - `state` is 'loading' until the stream has ended ('ok') or failed ('error'); `data` already
 *   holds the rows received so far, so the first rows can be shown immediately.
 * - Rows are published at most once per frame.
 * - Changing `params`/`cfg` aborts the running stream and starts a new one. The previous rows stay
 *   until the first rows of the new request arrive (so the list does not collapse).
 * - `initial` should be a stable constant (e.g. a module-level empty array).
 */
export function useTaskStream(
  cfg: ApiConfig,
  params: AggregationParams,
  enabled: boolean,
  initial: TaskExecution[],
) {
  const [result, setResult] = useState<Result>({ key: '', data: initial, state: 'loading', error: '' });
  const [token, setToken] = useState(0);
  const initialRef = useRef(initial);
  const paramsRef = useRef(params);
  paramsRef.current = params;

  const paramsKey = JSON.stringify(params);
  const runKey = `${cfg.baseUrl}|${cfg.namespace}|${paramsKey}|${token}`;

  useEffect(() => {
    if (!enabled) return;
    const ac = new AbortController();
    const acc: TaskExecution[] = [];
    let raf = 0;
    setResult((r) => ({ ...r, key: runKey, state: 'loading', error: '' }));

    const publish = () => {
      raf = 0;
      setResult((r) => ({ ...r, key: runKey, data: acc.slice() }));
    };

    streamTaskExecutions(cfg, paramsRef.current, ac.signal, (batch) => {
      for (const t of batch) acc.push(t);
      if (!raf) raf = requestAnimationFrame(publish);
    })
      .then(() => {
        if (ac.signal.aborted) return;
        if (raf) cancelAnimationFrame(raf);
        setResult({ key: runKey, data: acc.slice(), state: 'ok', error: '' });
      })
      .catch((e) => {
        if (ac.signal.aborted || isAbortError(e)) return;
        if (raf) cancelAnimationFrame(raf);
        setResult({ key: runKey, data: initialRef.current, state: 'error', error: describeError(e) });
      });

    return () => {
      ac.abort();
      if (raf) cancelAnimationFrame(raf);
    };
    // paramsRef carries the latest params; runKey changes whenever they (or cfg/token) do.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runKey, enabled]);

  const reload = useCallback(() => setToken((n) => n + 1), []);

  const current = enabled && result.key === runKey;
  return {
    data: result.data,
    state: current ? result.state : ('loading' as LoadState),
    error: current ? result.error : '',
    reload,
  };
}
