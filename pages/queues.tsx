import Link from 'next/link';
import { useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import Modal from '@/components/Modal';
import { EmptyPanel, ErrorPanel, InlineError, Skeleton } from '@/components/StatePanels';
import { useScheduler } from '@/context/SchedulerContext';
import { createTask, describeError } from '@/lib/api';
import { dayInTimezone, fmtDateTime, fromWallClock, toRFC3339, wallClock } from '@/lib/format';
import { useUrlState } from '@/lib/useUrlState';
import { useWorkers, workerName } from '@/lib/useWorkers';
import { TaskExecution, TaskExecutionMode, Worker } from '@/types/scheduler';

/**
 * URL params:
 *   selected — queue id (detail dialog: the workers that serve it)
 *   new      — "immediate" | "scheduled" (create-task dialog, so Back closes it)
 *   queue    — queue id the create-task dialog starts with
 *
 * Queues have no API of their own: they are the unique queue ids found across the workers, and
 * the detail is the inverse of the Workers page (queue -> workers).
 */

const SKELETON_CARDS = 4;
const CARD_MIN_HEIGHT = 'min-h-[9.5rem]';

interface QueueInfo {
  id: string;
  workers: Worker[];
}

function parseMode(v: string): TaskExecutionMode | null {
  return v === 'immediate' ? 'IMMEDIATE' : v === 'scheduled' ? 'SCHEDULED' : null;
}

function executionsHref(queueId: string, worker?: Worker) {
  const query: Record<string, string> = { queue_id: queueId };
  if (worker) query.worker = String(worker.id_int);
  return { pathname: '/executions', query };
}

/** Link to a task execution's detail, with the list on the day it runs (so the list matches). */
function taskHref(queueId: string, id: string | null, when: Date, timezone: string) {
  const query: Record<string, string> = {
    queue_id: queueId,
    day: dayInTimezone(when, timezone),
  };
  if (id) {
    query.selected = id;
    query.selected_queue = queueId;
  }
  return { pathname: '/executions', query };
}

/** The server answers with the created TaskExecution; be lenient about a { success } wrapper. */
function createdTaskId(res: unknown): string | null {
  const r = res as { id?: unknown; success?: unknown } | null;
  const t = (r && typeof r.id === 'string' ? r : null) ??
    (Array.isArray(r?.success) ? r?.success[0] : r?.success);
  const id = (t as Partial<TaskExecution> | null | undefined)?.id;
  return typeof id === 'string' && id ? id : null;
}

// ---------------------------------------------------------------------------------------------
// Create task (run now / schedule)
// ---------------------------------------------------------------------------------------------

function CreateTaskForm({
  mode,
  initialQueue,
  queueOptions,
  onClose,
}: {
  mode: TaskExecutionMode;
  initialQueue: string;
  queueOptions: string[];
  onClose: () => void;
}) {
  const { cfg, timezone } = useScheduler();
  const [queueId, setQueueId] = useState(initialQueue);
  const [inputText, setInputText] = useState('{\n  \n}');
  // Default run time: five minutes from now, in the selected timezone, seconds included.
  const [date, setDate] = useState(() => wallClock(new Date(Date.now() + 5 * 60000), timezone).date);
  const [time, setTime] = useState(() => wallClock(new Date(Date.now() + 5 * 60000), timezone).time);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Set once the server accepted the task: the dialog then shows where to find it.
  const [created, setCreated] = useState<{
    queueId: string;
    id: string | null;
    when: Date;
  } | null>(null);

  const scheduled = mode === 'SCHEDULED';

  // The chosen instant (null while the date/time fields are not valid).
  const runAt = useMemo(() => {
    try {
      return fromWallClock(date, time, timezone);
    } catch {
      return null;
    }
  }, [date, time, timezone]);

  const setFromNow = (minutes: number) => {
    const w = wallClock(new Date(Date.now() + minutes * 60000), timezone);
    setDate(w.date);
    setTime(w.time);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setError(null);

    let input: unknown;
    try {
      input = inputText.trim() ? JSON.parse(inputText) : null;
    } catch {
      setError('Input is not valid JSON.');
      return;
    }
    const q = queueId.trim();
    if (!q) return setError('Queue ID is required.');

    let when: Date;
    if (scheduled) {
      if (!runAt) return setError(`Enter a valid date and time (HH:MM:SS) in ${timezone}.`);
      when = runAt;
    } else {
      when = new Date();
    }

    setBusy(true);
    try {
      const iso = toRFC3339(when, timezone);
      const res = await createTask(cfg, {
        namespace: cfg.namespace,
        queue_id: q,
        input,
        user_time: iso,
        scheduled_run_at: iso,
        execution_mode: mode,
      });
      setCreated({ queueId: q, id: createdTaskId(res), when });
    } catch (err) {
      setError(`Could not create the task: ${describeError(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const inPast = scheduled && runAt !== null && runAt.getTime() < Date.now();

  if (created) {
    return (
      <div className="space-y-3" role="status">
        <div className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-3 text-sm text-emerald-800">
          <div className="font-semibold">{scheduled ? 'Task scheduled' : 'Task submitted'}</div>
          <div className="mt-0.5 break-all font-mono text-xs">{created.queueId}</div>
          <div className="mt-1 text-xs">
            {scheduled
              ? `Runs ${fmtDateTime(created.when.toISOString(), timezone, { weekday: true })}`
              : 'It is set to run right away.'}
          </div>
          {created.id && (
            <div className="mt-1 break-all font-mono text-[10px] text-emerald-700">{created.id}</div>
          )}
        </div>
        {!created.id && (
          <p className="text-xs text-slate-500">
            The server did not say which task it created, so the link below opens the list for that
            day instead.
          </p>
        )}
        <div className="flex flex-col gap-2 sm:flex-row sm:justify-end">
          <button type="button" className="btn" onClick={() => setCreated(null)}>
            Create another
          </button>
          <button type="button" className="btn" onClick={onClose}>
            Close
          </button>
          <Link
            className="btn btn-primary"
            href={taskHref(created.queueId, created.id, created.when, timezone)}
          >
            {created.id ? 'View task execution →' : 'View executions →'}
          </Link>
        </div>
      </div>
    );
  }

  return (
    <form onSubmit={submit} className="space-y-3">
      <div>
        <label className="label" htmlFor="nt-ns">
          Namespace
        </label>
        <input id="nt-ns" className="input font-mono" value={cfg.namespace} disabled />
      </div>
      <div>
        <label className="label" htmlFor="nt-queue">
          Queue ID
        </label>
        <input
          id="nt-queue"
          className="input font-mono"
          list="nt-queues"
          placeholder="sendInvoice()"
          value={queueId}
          autoCapitalize="off"
          autoCorrect="off"
          onChange={(e) => setQueueId(e.target.value)}
          autoFocus={!initialQueue}
        />
        <datalist id="nt-queues">
          {queueOptions.map((q) => (
            <option key={q} value={q} />
          ))}
        </datalist>
      </div>

      {scheduled ? (
        <div className="space-y-2">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="label" htmlFor="nt-date">
                Date ({timezone})
              </label>
              <input
                id="nt-date"
                type="date"
                className="input"
                value={date}
                onChange={(e) => setDate(e.target.value)}
              />
            </div>
            <div>
              <label className="label" htmlFor="nt-time">
                Time (HH:MM:SS)
              </label>
              <input
                id="nt-time"
                className="input font-mono"
                inputMode="numeric"
                placeholder="19:00:00"
                value={time}
                autoComplete="off"
                onChange={(e) => setTime(e.target.value)}
              />
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-slate-500">From now:</span>
            {[
              ['+1 min', 1],
              ['+5 min', 5],
              ['+1 hour', 60],
            ].map(([label, m]) => (
              <button
                key={label}
                type="button"
                className="btn !px-2 !py-1 text-xs"
                onClick={() => setFromNow(m as number)}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="min-h-[2.5rem] text-xs text-slate-500" aria-live="polite">
            {runAt ? (
              <>
                Runs {fmtDateTime(runAt.toISOString(), timezone, { weekday: true })}
                <span className="block break-all font-mono text-[10px] text-slate-400">
                  {toRFC3339(runAt, timezone)}
                </span>
                {inPast && (
                  <span className="block text-amber-700">
                    This time has already passed; the server decides what happens to it.
                  </span>
                )}
              </>
            ) : (
              <span className="text-red-600">Not a valid date and time.</span>
            )}
          </div>
        </div>
      ) : (
        <p className="rounded-md bg-slate-50 px-3 py-2 text-sm text-slate-600">
          The task is submitted to run right away.
        </p>
      )}

      <div>
        <label className="label" htmlFor="nt-input">
          Input (JSON)
        </label>
        <textarea
          id="nt-input"
          className="input h-32 font-mono"
          value={inputText}
          onChange={(e) => setInputText(e.target.value)}
        />
      </div>
      {error && <InlineError message={error} />}
      <div className="flex justify-end gap-2">
        <button type="button" className="btn" onClick={onClose} disabled={busy}>
          Cancel
        </button>
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy ? 'Submitting…' : scheduled ? 'Schedule task' : 'Run now'}
        </button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------------------------

export default function QueuesPage() {
  const { cfg, timezone } = useScheduler();
  const { get, open, close } = useUrlState();
  const { workers, state, error, reload } = useWorkers();

  const selectedId = get('selected');
  const newMode = parseMode(get('new'));
  const newQueue = get('queue');

  // queue -> workers (the inverse of the Workers page)
  const queues = useMemo<QueueInfo[]>(() => {
    const m = new Map<string, Worker[]>();
    for (const w of workers) {
      for (const q of Object.keys(w.queue ?? {})) {
        const list = m.get(q);
        if (list) list.push(w);
        else m.set(q, [w]);
      }
    }
    return Array.from(m, ([id, ws]) => ({
      id,
      workers: ws.sort((a, b) => a.id_int - b.id_int),
    })).sort((a, b) => a.id.localeCompare(b.id));
  }, [workers]);

  const selected = selectedId ? (queues.find((q) => q.id === selectedId) ?? null) : null;
  const queueIds = useMemo(() => queues.map((q) => q.id), [queues]);

  const initialLoading = state === 'loading' && workers.length === 0;
  const refreshing = state === 'loading' && workers.length > 0;

  const openCreate = (queueId: string, mode: 'immediate' | 'scheduled') =>
    open('new', mode, { queue: queueId });

  const actionButtons = (queueId: string, className = '') => (
    <div className={`grid grid-cols-2 gap-2 ${className}`}>
      <button className="btn" onClick={() => openCreate(queueId, 'immediate')}>
        Run now
      </button>
      <button className="btn" onClick={() => openCreate(queueId, 'scheduled')}>
        Schedule…
      </button>
    </div>
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <div>
          <h1 className="text-xl font-semibold">Queues</h1>
          <p className="text-xs text-slate-500">
            Queues served by the workers in namespace{' '}
            <code className="font-mono">{cfg.namespace}</code>
          </p>
        </div>
        <button
          className="btn w-full min-w-[5.5rem] sm:ml-auto sm:w-auto"
          onClick={reload}
          disabled={state === 'loading'}
        >
          {state === 'loading' ? 'Loading…' : 'Refresh'}
        </button>
      </div>

      <div aria-busy={state === 'loading'}>
        {state === 'error' ? (
          <div className="card">
            <ErrorPanel
              minHeight="min-h-[16rem]"
              title="Could not load queues"
              message={error}
              onRetry={reload}
            />
          </div>
        ) : !initialLoading && queues.length === 0 ? (
          <div className="card">
            <EmptyPanel
              minHeight="min-h-[16rem]"
              message="No queues found. No worker in this namespace serves a queue yet."
            />
          </div>
        ) : (
          <div
            className={`grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3 ${
              refreshing ? 'opacity-60 transition-opacity' : 'transition-opacity'
            }`}
          >
            {initialLoading
              ? Array.from({ length: SKELETON_CARDS }, (_, i) => (
                  <Skeleton key={i} className="h-[9.5rem] w-full" />
                ))
              : queues.map((q) => (
                  <div key={q.id} className={`card flex ${CARD_MIN_HEIGHT} flex-col p-3`}>
                    <button
                      type="button"
                      className="flex-1 rounded text-left"
                      onClick={() => open('selected', q.id)}
                    >
                      <div className="break-all font-mono text-sm font-semibold">{q.id}</div>
                      <div className="mt-0.5 text-xs text-slate-500">
                        {q.workers.length} worker{q.workers.length === 1 ? '' : 's'}
                      </div>
                      <div className="mt-2 flex flex-wrap gap-1">
                        {q.workers.map((w) => (
                          <span
                            key={w.id}
                            className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-xs text-slate-700"
                          >
                            {workerName(w)}
                          </span>
                        ))}
                      </div>
                    </button>
                    {actionButtons(q.id, 'mt-3')}
                  </div>
                ))}
          </div>
        )}
      </div>

      {selectedId && (
        <Modal title="Queue" wide onClose={() => close('selected')}>
          {initialLoading ? (
            <div className="space-y-3" aria-busy="true">
              <Skeleton className="h-6 w-1/2" />
              <Skeleton className="h-32" />
            </div>
          ) : state === 'error' ? (
            <ErrorPanel
              minHeight="min-h-[12rem]"
              title="Could not load workers"
              message={error}
              onRetry={reload}
            />
          ) : (
            <div className="space-y-4">
              <div className="break-all font-mono text-base font-semibold">{selectedId}</div>

              {actionButtons(selectedId, 'sm:max-w-xs')}

              <div>
                <div className="label">
                  Workers serving this queue{selected ? ` (${selected.workers.length})` : ''}
                </div>
                {!selected ? (
                  <p className="rounded-md bg-slate-50 px-3 py-2 text-sm text-slate-600">
                    No worker serves this queue right now. Tasks submitted to it will wait until
                    one does.
                  </p>
                ) : (
                  <ul className="divide-y divide-slate-100 rounded-md border border-slate-200">
                    {selected.workers.map((w) => (
                      <li
                        key={w.id}
                        className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="break-all font-mono text-sm font-medium">
                            {workerName(w)}
                          </div>
                          <div className="text-xs text-slate-500">node {w.id_int}</div>
                        </div>
                        <Link
                          className="btn !px-2 !py-1 text-xs"
                          href={executionsHref(selected.id, w)}
                        >
                          Executions →
                        </Link>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              <Link className="btn w-full sm:w-auto" href={executionsHref(selectedId)}>
                All executions of this queue →
              </Link>
            </div>
          )}
        </Modal>
      )}

      {newMode && (
        <Modal
          title={newMode === 'IMMEDIATE' ? 'Run a task now' : 'Schedule a task'}
          onClose={() => close('new')}
        >
          <CreateTaskForm
            mode={newMode}
            initialQueue={newQueue}
            queueOptions={queueIds}
            onClose={() => close('new')}
          />
        </Modal>
      )}
    </div>
  );
}
