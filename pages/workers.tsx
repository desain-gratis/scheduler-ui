import Link from 'next/link';
import { EmptyPanel, ErrorPanel, Skeleton } from '@/components/StatePanels';
import { useScheduler } from '@/context/SchedulerContext';
import { fmtDateTime } from '@/lib/format';
import { useWorkers, workerName } from '@/lib/useWorkers';

const SKELETON_CARDS = 3;
const CARD_MIN_HEIGHT = 'min-h-[10.5rem]';

export default function WorkersPage() {
  const { cfg, timezone } = useScheduler();
  const { workers, state, error, reload } = useWorkers();

  const initialLoading = state === 'loading' && workers.length === 0;
  const refreshing = state === 'loading' && workers.length > 0;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <div>
          <h1 className="text-xl font-semibold">Workers</h1>
          <p className="text-xs text-slate-500">
            Nodes running tasks in namespace <code className="font-mono">{cfg.namespace}</code>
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
              title="Could not load workers"
              message={error}
              onRetry={reload}
            />
          </div>
        ) : !initialLoading && workers.length === 0 ? (
          <div className="card">
            <EmptyPanel minHeight="min-h-[16rem]" message="No workers are registered in this namespace." />
          </div>
        ) : (
          <div
            className={`grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3 ${
              refreshing ? 'opacity-60 transition-opacity' : 'transition-opacity'
            }`}
          >
            {initialLoading
              ? Array.from({ length: SKELETON_CARDS }, (_, i) => (
                  <Skeleton key={i} className="h-[10.5rem] w-full" />
                ))
              : workers.map((w) => {
                  const queues = Object.keys(w.queue ?? {}).sort();
                  return (
                    <div key={w.id} className={`card flex ${CARD_MIN_HEIGHT} flex-col p-3`}>
                      <div className="flex items-baseline justify-between gap-2">
                        <div className="break-all font-mono text-sm font-semibold">
                          {workerName(w)}
                        </div>
                        <div className="shrink-0 text-xs text-slate-500">node {w.id_int}</div>
                      </div>
                      <div className="mt-0.5 break-all font-mono text-[10px] text-slate-400">
                        {w.log_url || '—'}
                      </div>
                      <div className="mt-2 flex flex-wrap gap-1">
                        {queues.length === 0 ? (
                          <span className="text-xs text-slate-500">No queues</span>
                        ) : (
                          queues.map((q) => (
                            <span
                              key={q}
                              className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-xs text-slate-700"
                            >
                              {q}
                            </span>
                          ))
                        )}
                      </div>
                      <div className="mt-2 text-xs text-slate-500">
                        Registered {fmtDateTime(w.published_at, timezone, { weekday: true })}
                      </div>
                      <Link
                        className="btn mt-auto w-full"
                        href={{ pathname: '/executions', query: { worker: String(w.id_int) } }}
                      >
                        Executions →
                      </Link>
                    </div>
                  );
                })}
          </div>
        )}
      </div>
    </div>
  );
}
