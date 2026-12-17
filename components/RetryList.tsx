import { useCallback } from 'react';
import { Skeleton } from '@/components/StatePanels';
import StatusBadge from '@/components/StatusBadge';
import { useScheduler } from '@/context/SchedulerContext';
import { getTaskExecution } from '@/lib/api';
import { sortedRetryIds, subtaskLabel } from '@/lib/subtasks';
import { useAsyncData } from '@/lib/useAsyncData';
import { TaskExecution } from '@/types/scheduler';

const NO_TASK = null as TaskExecution | null;
const NO_IDS: string[] = [];

function Row({
  id,
  queueId,
  known,
  fmt,
  onOpen,
}: {
  id: string;
  queueId: string;
  known: TaskExecution | null;
  fmt: (iso?: string | null) => string;
  onOpen: () => void;
}) {
  const { cfg, ready } = useScheduler();
  const fetcher = useCallback(
    (signal: AbortSignal) => getTaskExecution(cfg, queueId, id, { signal }),
    [cfg, queueId, id],
  );
  const { data } = useAsyncData(fetcher, ready && !known, NO_TASK);
  const t = known ?? (data?.id === id ? data : null);
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        className="flex h-11 w-full items-center gap-3 px-3 text-left hover:bg-slate-50"
      >
        <span className="w-10 shrink-0 font-mono text-sm font-medium text-indigo-700">
          {subtaskLabel(id)}
        </span>
        <span className="flex min-w-0 flex-1 items-center gap-2">
          {t ? <StatusBadge status={t.status} /> : <Skeleton className="h-5 w-20" />}
          <span className="truncate font-mono text-xs text-slate-500">
            {t ? fmt(t.scheduled_run_at) : ''}
          </span>
        </span>
        <span aria-hidden className="text-slate-400">
          →
        </span>
      </button>
    </li>
  );
}

/** The retry tasks of a (parent) task: one row each, opening that task. */
export function retryIdsOf(task: TaskExecution, extra: string[] = NO_IDS): string[] {
  return Array.from(new Set([...sortedRetryIds(task), ...extra])).sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true }),
  );
}

export default function RetryList({
  task,
  known,
  extraRetryIds,
  fmt,
  onOpen,
}: {
  task: TaskExecution;
  known: (id: string) => TaskExecution | null;
  extraRetryIds?: string[];
  fmt: (iso?: string | null) => string;
  onOpen: (id: string) => void;
}) {
  const ids = retryIdsOf(task, extraRetryIds);
  if (ids.length === 0) return null;
  return (
    <div>
      <div className="label">Retry tasks ({ids.length})</div>
      <ul className="divide-y divide-slate-100 rounded-md border border-slate-200">
        {ids.map((id) => (
          <Row
            key={id}
            id={id}
            queueId={task.queue_id}
            known={known(id)}
            fmt={fmt}
            onOpen={() => onOpen(id)}
          />
        ))}
      </ul>
    </div>
  );
}
