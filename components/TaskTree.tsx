import { useCallback } from 'react';
import { Skeleton } from '@/components/StatePanels';
import StatusBadge from '@/components/StatusBadge';
import { useScheduler } from '@/context/SchedulerContext';
import { getTaskExecution } from '@/lib/api';
import { subtaskLabel } from '@/lib/subtasks';
import { useAsyncData } from '@/lib/useAsyncData';
import { useTaskFamily } from '@/lib/useTaskFamily';
import { TaskExecution } from '@/types/scheduler';

const NO_TASK = null as TaskExecution | null;

function Row({
  id,
  label,
  indent,
  current,
  queueId,
  known,
  fetchIfMissing,
  fmt,
  onOpen,
}: {
  id: string;
  label: string;
  indent?: boolean;
  /** The task being viewed: highlighted, not a link. */
  current?: boolean;
  queueId: string;
  known: TaskExecution | null;
  fetchIfMissing: boolean;
  fmt: (iso?: string | null) => string;
  onOpen: () => void;
}) {
  const { cfg, ready } = useScheduler();
  const fetcher = useCallback(
    (signal: AbortSignal) => getTaskExecution(cfg, queueId, id, { signal }),
    [cfg, queueId, id],
  );
  const { data } = useAsyncData(fetcher, ready && fetchIfMissing && !known, NO_TASK);
  const t = known ?? (data?.id === id ? data : null);

  const body = (
    <>
      <span
        className={`flex shrink-0 items-center gap-1 font-mono text-sm font-medium ${
          indent ? 'w-16' : 'w-[4.5rem]'
        } ${current ? 'text-indigo-900' : 'text-indigo-700'}`}
      >
        {indent && (
          <span aria-hidden className="text-slate-300">
            └
          </span>
        )}
        {label}
      </span>
      <span className="flex min-w-0 flex-1 items-center gap-2">
        {t ? <StatusBadge status={t.status} /> : <Skeleton className="h-5 w-20" />}
        <span className="truncate font-mono text-xs text-slate-500">
          {t ? fmt(t.scheduled_run_at) : ''}
        </span>
      </span>
      <span aria-hidden className="text-xs text-slate-400">
        {current ? 'viewing' : '→'}
      </span>
    </>
  );

  return (
    <li className={indent ? 'pl-4' : ''}>
      {current ? (
        <div
          aria-current="true"
          className="flex h-11 items-center gap-3 bg-indigo-50 px-3"
        >
          {body}
        </div>
      ) : (
        <button
          type="button"
          onClick={onOpen}
          className="flex h-11 w-full items-center gap-3 px-3 text-left hover:bg-slate-50"
        >
          {body}
        </button>
      )}
    </li>
  );
}

/**
 * Hierarchy of a task: the parent (original) task on top, its retry tasks indented below it. The
 * task being viewed is highlighted; every other row opens that task. Looks the same whether you
 * are on the parent or on one of its retries.
 */
export default function TaskTree({
  current,
  known,
  extraRetryIds,
  fmt,
  onOpen,
}: {
  current: TaskExecution;
  known: (id: string) => TaskExecution | null;
  extraRetryIds?: string[];
  fmt: (iso?: string | null) => string;
  onOpen: (id: string) => void;
}) {
  const { rootId, root, retryIds } = useTaskFamily(current, known, extraRetryIds);
  const queueId = current.queue_id;
  return (
    <div>
      <div className="label">Parent and retry tasks ({retryIds.length})</div>
      <ul className="divide-y divide-slate-100 rounded-md border border-slate-200">
        <Row
          id={rootId}
          label="Parent"
          current={current.id === rootId}
          queueId={queueId}
          known={root}
          fetchIfMissing={false}
          fmt={fmt}
          onOpen={() => onOpen(rootId)}
        />
        {retryIds.map((id) => (
          <Row
            key={id}
            id={id}
            label={subtaskLabel(id)}
            indent
            current={current.id === id}
            queueId={queueId}
            known={current.id === id ? current : known(id)}
            fetchIfMissing
            fmt={fmt}
            onOpen={() => onOpen(id)}
          />
        ))}
      </ul>
    </div>
  );
}
