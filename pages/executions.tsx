import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AutoSizer, List } from 'react-virtualized';
import type { ListRowProps } from 'react-virtualized';
import Modal from '@/components/Modal';
import { EmptyPanel, ErrorPanel, InlineError, Skeleton } from '@/components/StatePanels';
import StatusBadge from '@/components/StatusBadge';
import { useToast } from '@/components/Toast';
import { useScheduler } from '@/context/SchedulerContext';
import { cancelTaskExecution, describeError, getTaskExecution } from '@/lib/api';
import { dayInTimezone, fmtDateTime, prettyJson } from '@/lib/format';
import { isValidYmd } from '@/lib/params';
import { isRootTask, sortedRetryIds, subtaskLabel } from '@/lib/subtasks';
import { useAsyncData } from '@/lib/useAsyncData';
import { useTaskStream } from '@/lib/useTaskStream';
import { useMediaQuery } from '@/lib/useMediaQuery';
import { parseTaskEvent, taskSocketUrl, useLiveTasks, useLiveTaskStore } from '@/lib/useLiveTasks';
import { useUrlState } from '@/lib/useUrlState';
import { useWebSocket } from '@/lib/useWebSocket';
import { useWorkers, workerName } from '@/lib/useWorkers';
import {
  AggregationParams,
  ALL_EXECUTION_STATUSES,
  ExecutionStatus,
  TaskExecution,
} from '@/types/scheduler';

/**
 * URL params (all optional) — the page is fully described by its URL:
 *   queue_id, recurring_task_id, worker (node number, or "none" = unassigned), status (repeatable), q (search),
 *   day (YYYY-MM-DD, or "all"; absent = today in the selected timezone),
 *   (Only root tasks are listed; retry tasks are reached from their parent's detail.)
 *   selected (execution id => detail dialog; looked up by id on the server together with
 *   selected_queue, or queue_id when set)
 *
 * The list is sorted by scheduled time, ascending, and virtualized (react-virtualized) so that
 * thousands of executions stay smooth. When it opens (and whenever the filters change) it is
 * positioned at the current time.
 */

const CANCELLABLE: ExecutionStatus[] = ['PENDING', 'IN_PROGRESS'];
const EMPTY_TASKS: TaskExecution[] = [];
const NO_TASK = null as TaskExecution | null;
/** How long the list waits for the websocket to connect before loading anyway. */
const WS_WAIT_MS = 3000;

// Row geometry (px). Rows have a fixed height, which is what lets the list virtualize cheaply
// and keeps the layout from shifting while data loads.
const CARD_ROW_HEIGHT = 116; // phones: 108px card + 8px gap
const TABLE_ROW_HEIGHT = 52; // md and up
const SKELETON_ROWS = 8;
// Same breakpoint as Tailwind's `md:`.
const DESKTOP_QUERY = '(min-width: 768px)';
// The Output column only appears from `lg`; below that the columns fit a tablet without clipping.
const TABLE_GRID =
  'grid grid-cols-[12.5rem_minmax(6rem,1fr)_8.5rem_8rem_5.5rem] items-center gap-x-3 lg:grid-cols-[12.5rem_minmax(7rem,1fr)_8.5rem_8rem_minmax(6rem,1fr)_5.5rem]';

function runTime(t: TaskExecution): number {
  const ms = new Date(t.scheduled_run_at).getTime();
  return isNaN(ms) ? 0 : ms;
}

/** First index scheduled at or after `ms`, or -1 when everything is in the past. */
function findNowIndex(list: TaskExecution[], ms: number): number {
  return list.findIndex((t) => runTime(t) >= ms);
}

/** One related task (a retry, or the task it retries) in the dialog: from the list when loaded, else looked up by id. */
function SubtaskItem({
  id,
  label,
  queueId,
  known,
  fmt,
  onOpen,
}: {
  id: string;
  /** Shown first; defaults to the short retry number (#1). */
  label?: string;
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
        <span className="w-14 shrink-0 font-mono text-sm font-medium text-indigo-700">
          {label ?? subtaskLabel(id)}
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

export default function ExecutionsPage() {
  const { cfg, timezone, ready: settingsReady } = useScheduler();
  const { get, getAll, push, open, close, ready: urlReady } = useUrlState();
  const toast = useToast();
  const ready = settingsReady && urlReady;
  const isDesktop = useMediaQuery(DESKTOP_QUERY);
  // Dates here always show the short day of week (default locale), e.g. to spot weekends.
  // "tc-jkt1 (node 1)" once the workers are loaded, plain "node 1" until then.
  const nodeLabel = (n: number) => {
    const name = nameOf(n);
    return name ? `${name} (node ${n})` : `node ${n}`;
  };
  const retryCountLabel = (n: number) => `${n} ${n === 1 ? 'retry' : 'retries'}`;
  const fmt = (iso?: string | null) => fmtDateTime(iso, timezone, { weekday: true });

  // ---- state that lives in the URL ----
  const queueId = get('queue_id');
  const recurringId = get('recurring_task_id');
  const dayParam = get('day');
  // Default view is today (in the selected timezone); "all" shows every day. `day` is '' for "all".
  const today = useMemo(() => dayInTimezone(new Date(), timezone), [timezone]);
  const day = dayParam === 'all' ? '' : isValidYmd(dayParam) ? dayParam : today;
  const workerParam = get('worker');
  const search = get('q');
  const selectedId = get('selected');
  // The server looks a task up by queue + id. Rows put the queue in `selected_queue`; links that
  // already filter by queue_id need nothing extra. Without either, the list is used instead.
  const selectedQueue = get('selected_queue') || get('queue_id');
  const statusKey = getAll('status').join(',');
  const statuses = useMemo(
    () =>
      (statusKey ? statusKey.split(',') : []).filter((s): s is ExecutionStatus =>
        (ALL_EXECUTION_STATUSES as string[]).includes(s),
      ),
    [statusKey],
  );

  // ---- local state: text being typed (committed to the URL on Enter / blur) and dialog state ----
  const [queueInput, setQueueInput] = useState('');
  const [searchInput, setSearchInput] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState('');
  const [cancelReason, setCancelReason] = useState('');
  // Row the list should scroll to. Set for one render, then cleared (see below).
  const [scrollIndex, setScrollIndex] = useState<number | undefined>(undefined);
  // Row briefly highlighted after scrolling to "now" (cleared on its own, see below).
  const [flash, setFlash] = useState<{ index: number; id: number } | null>(null);
  const flashSeq = useRef(0);

  useEffect(() => setQueueInput(queueId), [queueId]);
  useEffect(() => setSearchInput(search), [search]);
  useEffect(() => {
    setConfirming(false);
    setCancelReason('');
    setCancelError('');
  }, [selectedId]);

  // Workers: used for the filter and to show host names instead of node numbers.
  const { workers, nameOf } = useWorkers();

  // ---- data: loaded asynchronously once the URL has been read ----
  // GET /task/v1 streams the tasks and filters on the server: the day (in the selected timezone),
  // the worker and the queue. The status filter, search and "unassigned" stay in the browser, so
  // the status chips can keep showing counts for every status of the visible day.
  const taskParams = useMemo<AggregationParams>(
    () => ({
      timezone,
      start_date: day || undefined,
      end_date: day || undefined,
      assigned_node: /^\d+$/.test(workerParam) ? [Number(workerParam)] : undefined,
      queue_id: queueId || undefined,
    }),
    [timezone, day, workerParam, queueId],
  );

  // Live updates: the socket is opened BEFORE the list is requested, so nothing that happens in
  // between is missed. If it cannot connect (or is slow) the list loads anyway after a moment.
  const live = useLiveTaskStore();
  const wsUrl = useMemo(() => (ready ? taskSocketUrl(cfg) : null), [ready, cfg]);
  const [wsWaitedOut, setWsWaitedOut] = useState(false);
  const reloadRef = useRef<() => void>(() => {});
  // A live event for the task shown in the dialog (it may not be in the list at all).
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;
  const [detailEvent, setDetailEvent] = useState<TaskExecution | null>(null);
  const wsStatus = useWebSocket({
    url: wsUrl,
    onMessage: (data) => {
      const t = parseTaskEvent(data);
      if (!t) return;
      live.push(t);
      if (t.id === selectedIdRef.current) setDetailEvent(t);
    },
    // After a dropped connection events may have been missed: load the list again.
    onOpen: (reconnected) => reconnected && reloadRef.current(),
  });
  useEffect(() => {
    if (!wsUrl) return;
    setWsWaitedOut(false);
    const id = setTimeout(() => setWsWaitedOut(true), WS_WAIT_MS);
    return () => clearTimeout(id);
  }, [wsUrl]);
  const listEnabled = ready && (!wsUrl || wsStatus !== 'connecting' || wsWaitedOut);

  const {
    data: fetched,
    state,
    error,
    reload,
  } = useTaskStream(cfg, taskParams, listEnabled, EMPTY_TASKS);
  reloadRef.current = reload;
  const acceptLive = useCallback(
    (t: TaskExecution) => !queueId || t.queue_id === queueId,
    [queueId],
  );
  const tasks = useLiveTasks(live, fetched, state === 'loading', acceptLive);

  // Everything except the status filter, so the status chips can show counts for the visible day.
  const base = useMemo(() => {
    const s = search.trim().toLowerCase();
    return tasks.filter((t) => {
      // Retry tasks are not listed; the parent shows how many it has.
      if (!isRootTask(t)) return false;
      if (recurringId && t.recurring_task_id !== recurringId) return false;
      if (workerParam === 'none') {
        if (t.assignment_state) return false;
      } else if (workerParam && t.assignment_state?.assigned_to !== Number(workerParam)) {
        return false;
      }
      // Compare the calendar day in the selected timezone.
      if (day && dayInTimezone(new Date(t.scheduled_run_at), timezone) !== day) return false;
      if (s) {
        const hay = `${t.id} ${t.queue_id} ${prettyJson(t.input)} ${prettyJson(
          t.execution_state?.output,
        )}`.toLowerCase();
        if (!hay.includes(s)) return false;
      }
      return true;
    });
  }, [tasks, recurringId, workerParam, day, search, timezone]);

  // Then the status filter, sorted by scheduled time ascending (oldest first).
  const sorted = useMemo(
    () =>
      base
        .filter((t) => !statuses.length || statuses.includes(t.status))
        .sort((a, b) => runTime(a) - runTime(b)),
    [base, statuses],
  );

  const statusCounts = useMemo(() => {
    const m: Partial<Record<ExecutionStatus, number>> = {};
    for (const t of base) m[t.status] = (m[t.status] || 0) + 1;
    return m;
  }, [base]);

  const byId = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);
  const rootTotal = useMemo(() => tasks.filter(isRootTask).length, [tasks]);
  const loadedChildren = useMemo(() => {
    const m = new Map<string, number>();
    for (const t of tasks) if (t.parent_id) m.set(t.parent_id, (m.get(t.parent_id) ?? 0) + 1);
    return m;
  }, [tasks]);
  /** How many retry tasks a root task has (what the parent's retry_ids say, or what has been loaded). */
  const subtaskCount = (t: TaskExecution) =>
    Math.max(t.retry_ids?.length ?? 0, loadedChildren.get(t.id) ?? 0);

  // Rows of the previous query can still be in `tasks` while a new one streams in, so "loading
  // with nothing to show" is judged on the rows that pass the current filters.
  const initialLoading = state === 'loading' && base.length === 0;
  const refreshing = state === 'loading' && base.length > 0;

  // The dialog is filled from the quickest source: the list (live), a live event, or a lookup by
  // id on the server, which does not have to wait for the whole list.
  const fetchDetail = useCallback(
    (signal: AbortSignal) => getTaskExecution(cfg, selectedQueue, selectedId, { signal }),
    [cfg, selectedQueue, selectedId],
  );
  const hasDetailFetch = !!selectedId && !!selectedQueue;
  const {
    data: detail,
    state: detailState,
    error: detailError,
    reload: reloadDetail,
  } = useAsyncData(fetchDetail, ready && hasDetailFetch, NO_TASK);

  const selected = useMemo(() => {
    if (!selectedId) return null;
    return (
      tasks.find((t) => t.id === selectedId) ??
      (detailEvent?.id === selectedId ? detailEvent : null) ??
      (detail?.id === selectedId ? detail : null)
    );
  }, [tasks, selectedId, detailEvent, detail]);

  const dialogLoading = !selected && (hasDetailFetch ? detailState === 'loading' : initialLoading);
  const dialogFailed = !selected && (hasDetailFetch ? detailState === 'error' : state === 'error');
  const dialogError = hasDetailFetch ? detailError : error;
  const retryDialog = hasDetailFetch ? reloadDetail : reload;

  // ---- "current time" positioning ----
  // The first row scheduled from now on is marked; if everything is in the past, the newest row.
  const anchorIndex = useMemo(() => findNowIndex(sorted, Date.now()), [sorted]);

  const initialIndex = useMemo(() => {
    if (sorted.length === 0) return 0;
    // A specific past/future day is read from its start, not from "now".
    if (day && day !== today) return 0;
    return anchorIndex >= 0 ? anchorIndex : sorted.length - 1;
  }, [sorted.length, day, today, anchorIndex]);

  const filterKey = [cfg.baseUrl, cfg.namespace, queueId, recurringId, workerParam, day, search, statusKey].join(
    '|',
  );
  const pendingSnap = useRef(true);
  useEffect(() => {
    pendingSnap.current = true;
  }, [filterKey]);
  useEffect(() => {
    if (!pendingSnap.current || state !== 'ok' || sorted.length === 0) return;
    pendingSnap.current = false;
    setScrollIndex(initialIndex);
    if (anchorIndex >= 0 && initialIndex === anchorIndex) {
      setFlash({ index: anchorIndex, id: ++flashSeq.current });
    }
  }, [state, sorted.length, initialIndex, anchorIndex, filterKey]);

  // scrollToIndex only needs to be set for the render that performs the scroll; clearing it
  // afterwards stops the list from snapping back when the user scrolls or the data re-renders.
  useEffect(() => {
    if (scrollIndex === undefined) return;
    const id = requestAnimationFrame(() => setScrollIndex(undefined));
    return () => cancelAnimationFrame(id);
  }, [scrollIndex]);

  // The "now" marker is not permanent: it flashes briefly, then goes away.
  useEffect(() => {
    if (!flash) return;
    const id = setTimeout(() => setFlash(null), 1800);
    return () => clearTimeout(id);
  }, [flash]);

  const jumpToNow = () => {
    const i = findNowIndex(sorted, Date.now());
    setScrollIndex(i >= 0 ? i : sorted.length - 1);
    if (i >= 0) setFlash({ index: i, id: ++flashSeq.current });
  };

  // ---- URL-changing actions (each pushes a history entry) ----
  const commitQueue = () => {
    const v = queueInput.trim();
    if (v !== queueId) push({ queue_id: v });
  };
  const commitSearch = () => {
    const v = searchInput.trim();
    if (v !== search) push({ q: v });
  };
  const toggleStatus = (s: ExecutionStatus) =>
    push({ status: statuses.includes(s) ? statuses.filter((x) => x !== s) : [...statuses, s] });

  const cancel = async (t: TaskExecution) => {
    setCancelling(true);
    setCancelError('');
    try {
      await cancelTaskExecution(cfg, t, cancelReason);
      toast.notify({
        kind: 'success',
        title: 'Execution cancelled',
        message: `${t.queue_id} · ${fmt(t.scheduled_run_at)}`,
      });
      setConfirming(false);
      setCancelReason('');
      reload();
      reloadDetail();
    } catch (e) {
      setCancelError(describeError(e));
    } finally {
      setCancelling(false);
    }
  };

  // Anything other than the default view (today, no status filter).
  const hasFilters = statuses.length > 0 || dayParam !== '' || workerParam !== '';

  // Moves the dialog to another task (the one it retries / one of its retries). A push, so Back returns to this one.
  const openTask = (id: string, queueId: string) => push({ selected: id, selected_queue: queueId });

  // ---- rows ----
  const rowRenderer = ({ index, key, style }: ListRowProps) => {
    const t = sorted[index];
    // Set only while the row at "now" is being highlighted; a new id restarts the animation.
    const flashId = flash && flash.index === index ? flash.id : null;
    const rowKey = flashId ? `${key}:${flashId}` : key;

    if (!isDesktop) {
      return (
        <div key={rowKey} style={style} className="pb-2">
          <button
            type="button"
            onClick={() => open('selected', t.id, { selected_queue: t.queue_id })}
            className={`card block h-full w-full overflow-hidden p-3 text-left active:bg-slate-50 ${
              flashId ? 'now-flash' : ''
            }`}
          >
            <div className="flex items-start justify-between gap-2">
              <div className="font-mono text-xs font-medium sm:text-sm">
                {fmt(t.scheduled_run_at)}
              </div>
              <StatusBadge status={t.status} />
            </div>
            <div className="mt-1 truncate font-mono text-xs text-slate-600">{t.queue_id}</div>
            <div className="mt-1 flex gap-x-3 truncate text-xs text-slate-500">
              <span>{t.execution_mode}</span>
              {subtaskCount(t) > 0 && (
                <span className="font-medium text-indigo-600">↳ {retryCountLabel(subtaskCount(t))}</span>
              )}
              <span>
                {t.assignment_status}
                {t.assignment_state && ` → node ${t.assignment_state.assigned_to}`}
              </span>
            </div>
            {t.execution_state && (
              <div className="mt-1 truncate font-mono text-xs text-slate-600">
                {prettyJson(t.execution_state.output)}
              </div>
            )}
          </button>
        </div>
      );
    }

    return (
      <div
        key={rowKey}
        style={style}
        role="row"
        className={`${TABLE_GRID} border-b border-slate-100 px-3 hover:bg-slate-50 ${
          flashId ? 'now-flash' : ''
        }`}
      >
        <div className="whitespace-nowrap font-mono text-xs">
          {fmt(t.scheduled_run_at)}
        </div>
        <div className="truncate font-mono text-xs">{t.queue_id}</div>
        <div>
          <StatusBadge status={t.status} />
        </div>
        <div className="text-xs leading-tight">
          <div className="truncate">
            {t.assignment_status}
            {t.assignment_state && (
              <span className="text-slate-500"> → node {t.assignment_state.assigned_to}</span>
            )}
          </div>
          <div className="truncate text-slate-400">
            {t.execution_mode}
            {subtaskCount(t) > 0 && (
              <span className="font-medium text-indigo-600">
                {' · '}↳ {retryCountLabel(subtaskCount(t))}
              </span>
            )}
          </div>
        </div>
        <div className="hidden truncate font-mono text-xs text-slate-600 lg:block">
          {t.execution_state ? prettyJson(t.execution_state.output) : '—'}
        </div>
        <div className="text-right">
          <button className="btn" onClick={() => open('selected', t.id, { selected_queue: t.queue_id })}>
            Details
          </button>
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <div>
          <h1 className="text-xl font-semibold">Task executions</h1>
          <div className="flex h-4 items-center text-xs text-slate-500">
            {initialLoading ? (
              <Skeleton className="h-3 w-28" />
            ) : state === 'error' ? (
              'Could not load'
            ) : (
              <>
                {`${sorted.length} of ${rootTotal} shown`}
                <span
                  className="ml-2 inline-flex items-center gap-1"
                  role="status"
                  title={
                    wsStatus === 'open'
                      ? 'Receiving live updates'
                      : 'Live updates are off; reconnecting. Use Refresh to reload.'
                  }
                >
                  <span
                    aria-hidden
                    className={`h-1.5 w-1.5 rounded-full ${
                      wsStatus === 'open' ? 'bg-emerald-500' : 'bg-slate-300'
                    }`}
                  />
                  {wsStatus === 'open' ? 'Live' : 'Not live'}
                </span>
              </>
            )}
          </div>
        </div>
        <div className="grid w-full grid-cols-2 gap-3 sm:ml-auto sm:flex sm:w-auto sm:flex-wrap sm:items-end">
          <div className="col-span-2 sm:w-52">
            <label className="label" htmlFor="f-queue">
              Queue ID
            </label>
            <input
              id="f-queue"
              className="input font-mono"
              placeholder="sendInvoice()"
              value={queueInput}
              autoCapitalize="off"
              autoCorrect="off"
              onChange={(e) => setQueueInput(e.target.value)}
              onBlur={commitQueue}
              onKeyDown={(e) => e.key === 'Enter' && commitQueue()}
            />
          </div>
          <div className="col-span-2 sm:w-44">
            <label className="label" htmlFor="f-worker">
              Worker
            </label>
            <select
              id="f-worker"
              className="input"
              value={workerParam}
              onChange={(e) => push({ worker: e.target.value })}
            >
              <option value="">Any worker</option>
              {workers.map((w) => (
                <option key={w.id} value={String(w.id_int)}>
                  {workerName(w)} (node {w.id_int})
                </option>
              ))}
              {/* A worker from the URL that is not (yet) in the list must still be shown as selected. */}
              {workerParam && workerParam !== 'none' && !workers.some((w) => String(w.id_int) === workerParam) && (
                <option value={workerParam}>node {workerParam}</option>
              )}
              <option value="none">Unassigned</option>
            </select>
          </div>
          <div className="sm:w-40">
            <label className="label" htmlFor="f-day">
              Day ({timezone})
            </label>
            <input
              id="f-day"
              type="date"
              className="input"
              value={day}
              onChange={(e) => push({ day: e.target.value || 'all' })}
            />
          </div>
          <div className="flex items-end gap-2">
            <button className="btn flex-1" onClick={() => push({ day: null })}>
              Today
            </button>
            <button className="btn flex-1" onClick={() => push({ day: 'all' })}>
              All days
            </button>
          </div>
          <div className="col-span-2 sm:w-56">
            <label className="label" htmlFor="f-search">
              Search
            </label>
            <input
              id="f-search"
              className="input"
              placeholder="id, input, output…"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              onBlur={commitSearch}
              onKeyDown={(e) => e.key === 'Enter' && commitSearch()}
            />
          </div>
          <button
            className="btn btn-primary col-span-2 min-w-[5.5rem] sm:col-span-1"
            onClick={reload}
            disabled={state === 'loading'}
          >
            {state === 'loading' ? 'Loading…' : 'Refresh'}
          </button>
        </div>
      </div>

      {recurringId && (
        <div className="flex items-center gap-2 rounded-md border border-indigo-200 bg-indigo-50 px-3 py-2 text-sm text-indigo-800">
          <span className="min-w-0 break-all">
            Filtered by recurring task <code className="font-mono">{recurringId}</code>
          </span>
          <button
            className="ml-auto shrink-0 underline"
            onClick={() => push({ recurring_task_id: null })}
          >
            clear
          </button>
        </div>
      )}

      {/* Single scrollable row on phones, wrapping chips on larger screens */}
      <div className="-mx-3 flex min-h-[2.25rem] items-center gap-2 overflow-x-auto px-3 pb-1 sm:mx-0 sm:flex-wrap sm:px-0">
        {ALL_EXECUTION_STATUSES.map((s) => {
          const on = statuses.includes(s);
          return (
            <button
              key={s}
              onClick={() => toggleStatus(s)}
              aria-pressed={on}
              className={`shrink-0 whitespace-nowrap rounded-full border px-3 py-1.5 text-xs font-medium transition sm:px-2.5 sm:py-1 ${
                on
                  ? 'border-indigo-600 bg-indigo-600 text-white'
                  : 'border-slate-300 bg-white text-slate-600 hover:bg-slate-100'
              }`}
            >
              {s} <span className="opacity-70">{initialLoading ? '–' : statusCounts[s] || 0}</span>
            </button>
          );
        })}
        {hasFilters && (
          <button
            className="shrink-0 whitespace-nowrap text-xs text-slate-500 underline"
            onClick={() => push({ status: null, day: null, worker: null })}
          >
            reset filters
          </button>
        )}
      </div>

      {/*
        The list area has one fixed height for every state (loading, error, empty, data), so
        switching between them never moves the rest of the page.
      */}
      <div className="relative h-[70vh] min-h-[22rem] supports-[height:1dvh]:h-[70dvh]" aria-busy={state === 'loading'}>
        {state === 'error' ? (
          <div className="card h-full">
            <ErrorPanel
              minHeight="h-full"
              title="Could not load task executions"
              message={error}
              onRetry={reload}
            />
          </div>
        ) : !initialLoading && sorted.length === 0 ? (
          <div className="card h-full">
            <EmptyPanel
              minHeight="h-full"
              message={
                tasks.length === 0
                  ? 'No task executions found in this namespace.'
                  : day
                    ? `No executions on ${day} match the current filters.`
                    : 'No executions match the current filters.'
              }
            >
              <div className="flex flex-wrap justify-center gap-2">
                {day && tasks.length > 0 && (
                  <button className="btn" onClick={() => push({ day: 'all' })}>
                    Show all days
                  </button>
                )}
                {hasFilters && (
                  <button className="btn" onClick={() => push({ status: null, day: null, worker: null })}>
                    Reset filters
                  </button>
                )}
              </div>
            </EmptyPanel>
          </div>
        ) : (
          <div
            className={`flex h-full flex-col overflow-hidden md:rounded-lg md:border md:border-slate-200 md:bg-white md:shadow-sm ${
              refreshing ? 'opacity-60 transition-opacity' : 'transition-opacity'
            }`}
          >
            {isDesktop && (
              <div
                role="row"
                className={`${TABLE_GRID} shrink-0 border-b border-slate-200 bg-slate-50 py-2 pl-3 pr-7 text-xs font-semibold uppercase tracking-wide text-slate-500`}
              >
                <div>Scheduled</div>
                <div>Queue</div>
                <div>Status</div>
                <div>Assignment</div>
                <div className="hidden lg:block">Output</div>
                <div />
              </div>
            )}
            <div className="min-h-0 flex-1">
              {initialLoading ? (
                <div aria-hidden>
                  {Array.from({ length: SKELETON_ROWS }, (_, i) => (
                    <div
                      key={i}
                      style={{ height: isDesktop ? TABLE_ROW_HEIGHT : CARD_ROW_HEIGHT }}
                      className={isDesktop ? 'px-3 py-3' : 'pb-2'}
                    >
                      <Skeleton className="h-full w-full" />
                    </div>
                  ))}
                </div>
              ) : (
                <AutoSizer>
                  {({ height, width }: { height: number; width: number }) => (
                    <List
                      // Remount when switching between the card and table layouts (row height differs).
                      key={isDesktop ? 'table' : 'cards'}
                      width={width}
                      height={height}
                      rowCount={sorted.length}
                      rowHeight={isDesktop ? TABLE_ROW_HEIGHT : CARD_ROW_HEIGHT}
                      rowRenderer={rowRenderer}
                      overscanRowCount={6}
                      scrollToIndex={scrollIndex}
                      scrollToAlignment="center"
                    />
                  )}
                </AutoSizer>
              )}
            </div>
          </div>
        )}

        {!initialLoading && state !== 'error' && sorted.length > 0 && (
          <button
            className="btn btn-primary absolute bottom-3 right-4 shadow-lg"
            onClick={jumpToNow}
            aria-label="Scroll to the current time"
          >
            ↧ Now
          </button>
        )}
      </div>

      {selectedId && (
        <Modal title="Task execution" wide onClose={() => close('selected')}>
          {dialogLoading ? (
            <div className="space-y-3" aria-busy="true">
              <Skeleton className="h-6 w-1/2" />
              <Skeleton className="h-40" />
              <Skeleton className="h-24" />
            </div>
          ) : dialogFailed ? (
            <ErrorPanel
              minHeight="min-h-[12rem]"
              title="Could not load this execution"
              message={dialogError}
              onRetry={retryDialog}
            />
          ) : !selected ? (
            <EmptyPanel minHeight="min-h-[12rem]" message="This execution was not found.">
              <p className="max-w-sm text-xs">
                It may belong to a different queue or namespace than the one currently selected, or
                it may no longer exist.
              </p>
            </EmptyPanel>
          ) : (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center gap-3">
                <StatusBadge status={selected.status} />
                <code className="break-all font-mono text-xs text-slate-600">{selected.id}</code>
                {CANCELLABLE.includes(selected.status) && (
                  <div className={confirming ? 'w-full' : 'w-full sm:ml-auto sm:w-auto'}>
                    {confirming ? (
                      <div className="space-y-2">
                        <p className="text-sm text-slate-600">
                          {selected.status === 'IN_PROGRESS'
                            ? 'Cancel this running execution?'
                            : 'Cancel this execution?'}
                        </p>
                        <input
                          aria-label="Cancel reason (optional)"
                          className="input"
                          maxLength={500}
                          placeholder="Reason (optional)"
                          value={cancelReason}
                          disabled={cancelling}
                          onChange={(e) => setCancelReason(e.target.value)}
                        />
                        <div className="flex gap-2 sm:justify-end">
                          <button
                            className="btn flex-1 sm:flex-none"
                            disabled={cancelling}
                            onClick={() => setConfirming(false)}
                          >
                            Keep
                          </button>
                          <button
                            className="btn btn-danger flex-1 sm:flex-none"
                            disabled={cancelling}
                            onClick={() => cancel(selected)}
                          >
                            {cancelling ? 'Cancelling…' : 'Yes, cancel'}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <button
                        className="btn btn-danger w-full sm:w-auto"
                        onClick={() => setConfirming(true)}
                      >
                        Cancel execution
                      </button>
                    )}
                  </div>
                )}
              </div>
              {cancelError && <InlineError message={`Could not cancel the execution: ${cancelError}`} />}
              {selected.log_url && (
                <Link
                  className="btn w-full justify-center sm:w-auto"
                  // Opens in a new tab so the log can stay open while you keep browsing.
                  target="_blank"
                  rel="noopener"
                  href={{
                    pathname: '/log',
                    query: { queue_id: selected.queue_id, task_id: selected.id },
                  }}
                >
                  View log ↗
                </Link>
              )}

              <dl className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-sm sm:grid-cols-[9rem_minmax(0,1fr)]">
                <dt className="text-slate-500">Queue</dt>
                <dd className="break-all font-mono">{selected.queue_id}</dd>
                <dt className="text-slate-500">Scheduled run</dt>
                <dd>{fmt(selected.scheduled_run_at)}</dd>
                <dt className="text-slate-500">Actual run</dt>
                <dd>{fmt(selected.execution_state?.actual_run_at)}</dd>
                <dt className="text-slate-500">Completed</dt>
                <dd>{fmt(selected.execution_state?.completed_at)}</dd>
                <dt className="text-slate-500">Published</dt>
                <dd>{fmt(selected.published_at)}</dd>
                <dt className="text-slate-500">Mode</dt>
                <dd>{selected.execution_mode}</dd>
                {selected.retry_policy && !selected.retry_policy.disabled && (
                  <>
                    <dt className="text-slate-500">Retries</dt>
                    <dd>
                      {selected.retry_count ?? 0} of {selected.retry_policy.maximum_retry}
                    </dd>
                  </>
                )}
                {/* On a retry task the server repeats the parent's id here; that is not a recurring task. */}
                {(!selected.parent_id || (selected.recurring_task_id && selected.recurring_task_id !== selected.parent_id)) && (
                  <>
                    <dt className="text-slate-500">Recurring task</dt>
                    <dd className="break-all font-mono text-xs">{selected.recurring_task_id ?? '—'}</dd>
                  </>
                )}
                {selected.cancel_reason && (
                  <>
                    <dt className="text-slate-500">Cancel reason</dt>
                    <dd className="whitespace-pre-wrap break-words">{selected.cancel_reason}</dd>
                  </>
                )}
                <dt className="text-slate-500">Assignment</dt>
                <dd>
                  {selected.assignment_status}
                  {selected.assignment_state &&
                    ` — ${nodeLabel(selected.assignment_state.assigned_to)} (by ${nodeLabel(selected.assignment_state.assigned_by)}, ×${selected.assignment_state.assignment_count})`}
                </dd>
              </dl>
              {selected.parent_id && (
                <div>
                  <div className="label">Retry of</div>
                  <ul className="divide-y divide-slate-100 rounded-md border border-slate-200">
                    <SubtaskItem
                      id={selected.parent_id}
                      label="Parent"
                      queueId={selected.queue_id}
                      known={byId.get(selected.parent_id) ?? null}
                      fmt={fmt}
                      onOpen={() => openTask(selected.parent_id as string, selected.queue_id)}
                    />
                  </ul>
                </div>
              )}
              {sortedRetryIds(selected).length > 0 && (
                <div>
                  <div className="label">Retry tasks ({sortedRetryIds(selected).length})</div>
                  <ul className="divide-y divide-slate-100 rounded-md border border-slate-200">
                    {sortedRetryIds(selected).map((id) => (
                      <SubtaskItem
                        key={id}
                        id={id}
                        queueId={selected.queue_id}
                        known={byId.get(id) ?? null}
                        fmt={fmt}
                        onOpen={() => openTask(id, selected.queue_id)}
                      />
                    ))}
                  </ul>
                </div>
              )}
              <div>
                <div className="label">Input</div>
                <pre className="max-h-48 overflow-auto rounded-md bg-slate-900 p-3 font-mono text-xs text-slate-100">
                  {prettyJson(selected.input)}
                </pre>
              </div>
              {selected.execution_state?.error != null && (
                <div>
                  <div className="label">Error</div>
                  <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md bg-red-950 p-3 font-mono text-xs text-red-100">
                    {typeof selected.execution_state.error === 'string'
                      ? selected.execution_state.error
                      : prettyJson(selected.execution_state.error)}
                  </pre>
                </div>
              )}
              <div>
                <div className="label">Output</div>
                <pre className="max-h-48 overflow-auto rounded-md bg-slate-900 p-3 font-mono text-xs text-slate-100">
                  {selected.execution_state ? prettyJson(selected.execution_state.output) : '—'}
                </pre>
              </div>
            </div>
          )}
        </Modal>
      )}
    </div>
  );
}
