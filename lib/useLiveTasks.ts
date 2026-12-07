import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiConfig } from '@/lib/api';
import { TaskExecution } from '@/types/scheduler';

/** wss://host/ws?namespace=… derived from the API base URL (http→ws, https→wss). */
export function taskSocketUrl(cfg: ApiConfig): string | null {
  try {
    const u = new URL(cfg.baseUrl);
    u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
    u.pathname = u.pathname.replace(/\/+$/, '') + '/ws';
    u.search = '';
    u.searchParams.set('namespace', cfg.namespace);
    return u.toString();
  } catch {
    return null;
  }
}

/** Parses one websocket frame; returns the task execution it carries, or null for anything else. */
export function parseTaskEvent(data: string): TaskExecution | null {
  try {
    const m = JSON.parse(data);
    if (
      (m?.table === 'task-execution-created' || m?.table === 'task-execution-updated') &&
      m.task_execution &&
      typeof m.task_execution.id === 'string'
    ) {
      return m.task_execution as TaskExecution;
    }
  } catch {
    /* not JSON */
  }
  return null;
}

interface Store {
  /** Events received while the list was loading. Resolved when the list arrives. */
  pending: Map<string, TaskExecution>;
  /** Events applied on top of the loaded list. */
  overlay: Map<string, TaskExecution>;
  loading: boolean;
  lastBase: TaskExecution[] | null;
}

/**
 * Keeps the loaded task list up to date from websocket events (best effort).
 *
 * - Events (created or updated) replace / add the task with the same id.
 * - The socket is opened before the list is requested, so events can arrive while the list is
 *   loading (or streaming in). The list is a snapshot taken after the socket opened, so for tasks
 *   it already contains it wins over those early events (they could be older than the snapshot);
 *   early events for tasks it does not contain are added.
 * - Applying is batched to at most once per frame.
 *
 * Usage: `const live = useLiveTaskStore()` first (its `push` is what the socket calls), then
 * `useLiveTasks(live, fetchedList, isLoading, accept)` for the merged list.
 */
export function useLiveTaskStore() {
  const store = useRef<Store>({
    pending: new Map(),
    overlay: new Map(),
    loading: true,
    lastBase: null,
  });
  const [version, setVersion] = useState(0);
  const raf = useRef(0);

  const push = useCallback((t: TaskExecution) => {
    const s = store.current;
    if (s.loading) {
      s.pending.set(t.id, t);
      return;
    }
    s.overlay.set(t.id, t);
    if (!raf.current) {
      raf.current = requestAnimationFrame(() => {
        raf.current = 0;
        setVersion((v) => v + 1);
      });
    }
  }, []);

  useEffect(
    () => () => {
      if (raf.current) cancelAnimationFrame(raf.current);
    },
    [],
  );

  return { store, version, push };
}

export function useLiveTasks(
  live: ReturnType<typeof useLiveTaskStore>,
  base: TaskExecution[],
  loading: boolean,
  accept: (t: TaskExecution) => boolean,
): TaskExecution[] {
  const s = live.store.current;
  s.loading = loading;

  // The list changed (it may be growing while it streams in, or be a fresh load). Events that
  // the list does not contain yet stay applied; events for tasks it does contain are dropped,
  // because the list is at least as new.
  if (s.lastBase !== base) {
    s.lastBase = base;
    const ids = new Set(base.map((t) => t.id));
    const next = new Map<string, TaskExecution>();
    s.overlay.forEach((t, id) => {
      if (!ids.has(id)) next.set(id, t);
    });
    s.pending.forEach((t, id) => {
      if (!ids.has(id)) next.set(id, t);
    });
    s.pending.clear();
    s.overlay = next;
  }

  const version = live.version;
  return useMemo(() => {
    if (s.overlay.size === 0) return base;
    const m = new Map<string, TaskExecution>();
    base.forEach((t) => m.set(t.id, t));
    s.overlay.forEach((t, id) => {
      if (accept(t)) m.set(id, t);
    });
    return Array.from(m.values());
    // `version` is the signal that the overlay changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base, version, accept, s.overlay]);
}
