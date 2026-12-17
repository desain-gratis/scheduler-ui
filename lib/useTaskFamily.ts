import { useCallback, useMemo } from 'react';
import { useScheduler } from '@/context/SchedulerContext';
import { getTaskExecution } from '@/lib/api';
import { useAsyncData } from '@/lib/useAsyncData';
import { TaskExecution } from '@/types/scheduler';

const NO_TASK = null as TaskExecution | null;
const NO_IDS: string[] = [];

/**
 * The hierarchy a task belongs to: one root (the original task) and its retry tasks, which are
 * exclusive children of that root (one level only). Works from the root or from any retry task.
 *
 * - `known(id)` returns a task that is already loaded (e.g. from the list); otherwise the root is
 *   looked up by id.
 * - `extraRetryIds` adds retry ids learned elsewhere (loaded tasks, live events).
 */
export function useTaskFamily(
  task: TaskExecution | null,
  known: (id: string) => TaskExecution | null,
  extraRetryIds: string[] = NO_IDS,
) {
  const { cfg, ready } = useScheduler();
  const queueId = task?.queue_id ?? '';
  const rootId = task ? task.parent_id || task.id : '';

  const knownRoot = task ? (task.id === rootId ? task : known(rootId)) : null;
  const fetchRoot = useCallback(
    (signal: AbortSignal) => getTaskExecution(cfg, queueId, rootId, { signal }),
    [cfg, queueId, rootId],
  );
  const { data: fetched, state } = useAsyncData(fetchRoot, ready && !!task && !knownRoot, NO_TASK);
  const root = knownRoot ?? (fetched?.id === rootId ? fetched : null);

  const retryIds = useMemo(() => {
    const ids = new Set<string>([...(root?.retry_ids ?? []), ...extraRetryIds]);
    if (task && task.parent_id) ids.add(task.id); // the one being viewed is always part of it
    return Array.from(ids).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  }, [root, extraRetryIds, task]);

  return { rootId, root, retryIds, rootLoading: !!task && !root && state === 'loading' };
}
