import Link from 'next/link';
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { EmptyPanel, ErrorPanel, Skeleton } from '@/components/StatePanels';
import StatusBadge from '@/components/StatusBadge';
import { useScheduler } from '@/context/SchedulerContext';
import { describeError, getTaskExecution, isAbortError } from '@/lib/api';
import { fmtDateTime, fmtLogTime } from '@/lib/format';
import { parseLogLine, streamLines, tailUrlFromLogUrl } from '@/lib/logStream';
import { subtaskLabel } from '@/lib/subtasks';
import { useAsyncData } from '@/lib/useAsyncData';
import { useTaskFamily } from '@/lib/useTaskFamily';
import { parseTaskEvent, taskSocketUrl } from '@/lib/useLiveTasks';
import { useUrlState } from '@/lib/useUrlState';
import { useWebSocket } from '@/lib/useWebSocket';
import { LogEntry, TaskExecution } from '@/types/scheduler';

/**
 * URL params:
 *   queue_id, task_id  — which execution's log to show (both required)
 *
 * The execution is looked up first (to get its `log_url`), then the log is streamed from that
 * URL with `/tail` appended (live tail only, for now). Lines are newline-delimited JSON.
 */

const NO_TASK = null as TaskExecution | null;
/** Oldest lines are dropped beyond this, so a very chatty task cannot exhaust the phone's memory. */
const MAX_LINES = 5000;

type Conn = 'connecting' | 'live' | 'ended' | 'error';

// Terminal colours (on a dark background). Only the level is coloured; the rest stays plain.
const LEVEL_COLORS: Record<string, string> = {
  DEBUG: 'text-slate-500',
  INFO: 'text-sky-400',
  WARN: 'text-amber-400',
  WARNING: 'text-amber-400',
  ERROR: 'text-red-400',
};

/** One log line as plain text: `time LEVEL message`. Cheap to render (one div, three spans). */
const LogRow = memo(function LogRow({ e, timezone }: { e: LogEntry; timezone: string }) {
  const level = e.level.toUpperCase();
  return (
    <div
      className="whitespace-pre-wrap break-words"
      title={e.time ? fmtDateTime(e.time, timezone, { weekday: true }) : undefined}
    >
      {!e.unparsed && (
        <>
          <span className="text-slate-500">{fmtLogTime(e.time, timezone)}</span>{' '}
          <span className={`font-semibold ${LEVEL_COLORS[level] ?? 'text-slate-400'}`}>
            {level.padEnd(5)}
          </span>{' '}
        </>
      )}
      <span className={e.unparsed ? 'text-slate-500' : level === 'ERROR' ? 'text-red-300' : ''}>
        {e.msg}
      </span>
    </div>
  );
});

export default function LogPage() {
  const { cfg, timezone, ready: settingsReady } = useScheduler();
  const { ready: urlReady, get } = useUrlState();
  const ready = settingsReady && urlReady;

  const queueId = get('queue_id');
  const taskId = get('task_id');
  const hasParams = !!queueId && !!taskId;

  // ---- 1. find the execution (and its log_url) ----
  const fetchTask = useCallback(
    // One lookup by queue + id (GET /task?queue_id=…&id=…), not the whole queue's list.
    (signal: AbortSignal) => getTaskExecution(cfg, queueId, taskId, { signal }),
    [cfg, queueId, taskId],
  );
  const {
    data: fetchedTask,
    state: taskState,
    error: taskError,
    reload: reloadTask,
  } = useAsyncData(fetchTask, ready && hasParams, NO_TASK);

  // Live updates: the socket has no per-task subscription, so it delivers every task event and
  // the ones for this task (or its retries) are picked out here.
  const [liveTask, setLiveTask] = useState<TaskExecution | null>(null);
  const [liveRoot, setLiveRoot] = useState<TaskExecution | null>(null);
  const [liveRetryIds, setLiveRetryIds] = useState<string[]>([]);
  const taskIdRef = useRef(taskId);
  taskIdRef.current = taskId;
  const rootIdRef = useRef(taskId);
  // A freshly loaded task is at least as new as events that arrived while it loaded.
  useEffect(() => {
    setLiveTask(null);
    setLiveRoot(null);
    setLiveRetryIds([]);
  }, [fetchedTask, taskId]);
  useWebSocket({
    url: ready && hasParams ? taskSocketUrl(cfg) : null,
    onMessage: (data) => {
      const t = parseTaskEvent(data);
      if (!t) return;
      if (t.id === taskIdRef.current) setLiveTask(t);
      // The hierarchy: the root task (the original) and its retries, which may be new.
      if (t.id === rootIdRef.current) setLiveRoot(t);
      else if (t.parent_id === rootIdRef.current) {
        setLiveRetryIds((ids) => (ids.includes(t.id) ? ids : [...ids, t.id]));
      }
    },
  });
  const task = liveTask && liveTask.id === taskId ? liveTask : fetchedTask;
  const knownLive = useCallback((id: string) => (liveRoot?.id === id ? liveRoot : null), [liveRoot]);
  const { rootId, retryIds } = useTaskFamily(task, knownLive, liveRetryIds);
  rootIdRef.current = rootId || taskId;

  const tailUrl = task ? tailUrlFromLogUrl(task.log_url) : null;

  // ---- 2. stream the log ----
  const [entries, setEntries] = useState<LogEntry[]>([]);
  const [conn, setConn] = useState<Conn>('connecting');
  const [connError, setConnError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const seq = useRef(0);
  const pending = useRef<LogEntry[]>([]);
  const raf = useRef(0);

  // A different execution starts with an empty log.
  useEffect(() => {
    setEntries([]);
    seq.current = 0;
    pending.current = [];
  }, [tailUrl]);

  useEffect(() => {
    if (!tailUrl || !ready) return;
    const ac = new AbortController();
    setConn('connecting');
    setConnError('');

    // Lines arrive in bursts: collect them and render at most once per frame.
    const flush = () => {
      raf.current = 0;
      const batch = pending.current;
      if (!batch.length) return;
      pending.current = [];
      setEntries((prev) => {
        const next = prev.concat(batch);
        return next.length <= MAX_LINES ? next : next.slice(next.length - MAX_LINES);
      });
    };

    streamLines(cfg, tailUrl, ac.signal, {
      // The status line ("Live") already says it is connected; no popup.
      onOpen: () => setConn('live'),
      onLines: (lines) => {
        for (const l of lines) pending.current.push(parseLogLine(l, seq.current++));
        if (!raf.current) raf.current = requestAnimationFrame(flush);
      },
    })
      .then(() => {
        if (!ac.signal.aborted) {
          flush();
          setConn('ended');
        }
      })
      .catch((e) => {
        if (ac.signal.aborted || isAbortError(e)) return;
        flush();
        setConnError(describeError(e));
        setConn('error');
      });

    return () => {
      ac.abort();
      if (raf.current) cancelAnimationFrame(raf.current);
      raf.current = 0;
    };
  }, [tailUrl, ready, cfg, attempt]);

  // Sequence numbers are contiguous, so what is missing from the front was dropped.
  const dropped = entries.length ? entries[entries.length - 1].seq + 1 - entries.length : 0;

  // ---- follow the newest line unless the user scrolled up ----
  const box = useRef<HTMLDivElement>(null);
  const [follow, setFollow] = useState(true);

  useLayoutEffect(() => {
    const el = box.current;
    if (el && follow) el.scrollTop = el.scrollHeight;
  }, [entries, follow]);

  const onScroll = () => {
    const el = box.current;
    if (!el) return;
    setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < 24);
  };

  const jumpToLatest = () => {
    const el = box.current;
    if (el) el.scrollTop = el.scrollHeight;
    setFollow(true);
  };

  const executionHref = {
    pathname: '/executions',
    query: { queue_id: queueId, selected: taskId },
  };

  // ---- render ----
  const taskLoading = ready && hasParams && taskState === 'loading';

  return (
    <div className="space-y-3">
      <div className="space-y-2">
        <Link href={executionHref} className="inline-block text-sm text-indigo-700 hover:underline">
          ← Execution
        </Link>
        <h1 className="text-lg font-semibold sm:text-xl">Task log</h1>
        {/* Fixed-height meta block so it does not shift when the execution loads. */}
        <div className="min-h-[3.25rem] space-y-1">
          {taskLoading || !ready ? (
            <>
              <Skeleton className="h-5 w-2/3" />
              <Skeleton className="h-5 w-1/2" />
            </>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <code className="break-all font-mono text-xs text-slate-600">{taskId || '—'}</code>
                {task && <StatusBadge status={task.status} />}
              </div>
              <div className="break-all font-mono text-xs text-slate-500">{queueId || '—'}</div>
            </>
          )}
        </div>
        {/* Hierarchy: the parent task and its retry tasks, each with its own log. The one shown
            here is highlighted. Row height is reserved. */}
        <div className="flex min-h-[1.75rem] flex-wrap items-center gap-x-1.5 gap-y-1 text-sm">
          {task && (task.parent_id || retryIds.length > 0) && (
            <>
              {[
                { id: rootId, label: 'Parent', indent: false },
                ...retryIds.map((id) => ({ id, label: subtaskLabel(id), indent: true })),
              ].map((n) => (
                <span key={n.id} className="inline-flex items-center gap-1.5">
                  {n.indent && (
                    <span aria-hidden className="text-slate-300">
                      {n.id === retryIds[0] ? '└' : ''}
                    </span>
                  )}
                  {n.id === taskId ? (
                    <span
                      aria-current="true"
                      className="rounded-md bg-indigo-600 px-2 py-0.5 font-mono text-xs font-medium text-white"
                    >
                      {n.label}
                    </span>
                  ) : (
                    <Link
                      className="btn !px-2 !py-0.5 font-mono text-xs"
                      href={{ pathname: '/log', query: { queue_id: queueId, task_id: n.id } }}
                    >
                      {n.label}
                    </Link>
                  )}
                </span>
              ))}
            </>
          )}
        </div>
      </div>

      {!hasParams && ready ? (
        <EmptyPanel
          minHeight="min-h-[16rem]"
          message="No execution selected. Open an execution and choose “View log”."
        >
          <Link href="/executions" className="btn">
            Go to executions
          </Link>
        </EmptyPanel>
      ) : taskLoading || !ready ? (
        <Skeleton className="h-[70vh] min-h-[22rem] supports-[height:1dvh]:h-[70dvh]" />
      ) : taskState === 'error' ? (
        <ErrorPanel
          minHeight="min-h-[16rem]"
          title="Could not load this execution"
          message={taskError}
          onRetry={reloadTask}
        />
      ) : !task ? (
        <EmptyPanel minHeight="min-h-[16rem]" message="This execution was not found.">
          <p className="max-w-sm text-xs">
            It may belong to a different namespace than the one currently selected, or it may no
            longer exist.
          </p>
        </EmptyPanel>
      ) : !tailUrl ? (
        <EmptyPanel minHeight="min-h-[16rem]" message="This execution has no log available.">
          <p className="max-w-sm text-xs">
            {task.log_url
              ? `Its log URL (${task.log_url}) is not a valid http(s) address.`
              : 'The server did not provide a log URL for it (older tasks may not have one).'}
          </p>
        </EmptyPanel>
      ) : (
        <>
          {/* Status + controls. Fixed height: the text changes, the row does not. */}
          <div className="flex min-h-[2.25rem] flex-wrap items-center gap-x-3 gap-y-2">
            <div role="status" className="flex items-center gap-2 text-sm">
              <span
                aria-hidden
                className={`h-2 w-2 rounded-full ${
                  conn === 'live'
                    ? 'animate-pulse bg-emerald-500'
                    : conn === 'connecting'
                      ? 'animate-pulse bg-amber-400'
                      : conn === 'error'
                        ? 'bg-red-500'
                        : 'bg-slate-400'
                }`}
              />
              <span className="text-slate-700">
                {conn === 'live' && 'Live'}
                {conn === 'connecting' && 'Connecting…'}
                {conn === 'ended' && 'Stream ended'}
                {conn === 'error' && 'Disconnected'}
              </span>
              <span className="text-xs text-slate-500">
                {entries.length.toLocaleString()} line{entries.length === 1 ? '' : 's'}
              </span>
            </div>
            <div className="ml-auto flex gap-2">
              {(conn === 'ended' || conn === 'error') && (
                <button type="button" className="btn" onClick={() => setAttempt((n) => n + 1)}>
                  Reconnect
                </button>
              )}
              {!follow && (
                <button type="button" className="btn" onClick={jumpToLatest}>
                  ↧ Latest
                </button>
              )}
            </div>
          </div>

          {conn === 'error' && (
            <div
              role="alert"
              className="break-words rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700"
            >
              {connError}
            </div>
          )}
          {conn === 'ended' && (
            <p className="rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-600">
              The server closed the stream — the task has probably finished. Lines shown above
              stay here; Reconnect to keep listening.
            </p>
          )}

          <div
            ref={box}
            onScroll={onScroll}
            className="h-[70vh] min-h-[22rem] overflow-y-auto overscroll-contain rounded-md bg-slate-950 px-3 py-2 font-mono text-[0.7rem] leading-5 text-slate-200 supports-[height:1dvh]:h-[70dvh] sm:text-xs"
          >
            {dropped > 0 && (
              <div className="pb-1 text-slate-500">
                … {dropped.toLocaleString()} older lines hidden (showing the latest{' '}
                {MAX_LINES.toLocaleString()})
              </div>
            )}
            {entries.length === 0 ? (
              <div className="flex h-full items-center justify-center px-4 text-center text-slate-500">
                {conn === 'connecting'
                  ? 'Connecting to the log stream…'
                  : conn === 'live'
                    ? 'Waiting for log lines… (live tail shows lines written from now on)'
                    : 'No log lines were received.'}
              </div>
            ) : (
              entries.map((e) => <LogRow key={e.seq} e={e} timezone={timezone} />)
            )}
          </div>
        </>
      )}
    </div>
  );
}
