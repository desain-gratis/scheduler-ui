import {
  AggregationParams,
  CreateRecurringTaskInput,
  CreateTaskInput,
  DailyCount,
  HourlyCount,
  RecurringTask,
  TaskExecution,
  Worker,
} from '@/types/scheduler';

export interface ApiConfig {
  baseUrl: string;
  /** NOTE: "*" is currently broken on the server, a real namespace is required. */
  namespace: string;
}

export interface RequestOptions {
  /** Abort the request, e.g. when URL params changed and the response would be stale. */
  signal?: AbortSignal;
}

/**
 * status 0  => the request never got a response (offline, CORS, DNS, server down)
 * otherwise => HTTP status returned by the server
 */
export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function isAbortError(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { name?: string }).name === 'AbortError';
}

/** Human readable, safe to show to the user. */
export function describeError(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.status === 0) return e.message;
    if (e.status >= 500) return `Server error (${e.status}): ${e.message}`;
    return `Request failed (${e.status}): ${e.message}`;
  }
  return e instanceof Error ? e.message : String(e);
}

function joinUrl(base: string, path: string): string {
  return base.replace(/\/+$/, '') + path;
}

type Query = Record<string, string | string[] | undefined>;

/** Full URL for an API path; empty params are left out, arrays repeat the key. */
export function apiUrl(cfg: ApiConfig, path: string, query?: Query): string {
  const qs = new URLSearchParams();
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === '') continue;
      if (Array.isArray(v)) v.forEach((item) => qs.append(k, item));
      else qs.append(k, v);
    }
  }
  return joinUrl(cfg.baseUrl, path) + (qs.toString() ? `?${qs.toString()}` : '');
}

async function request<T>(
  cfg: ApiConfig,
  path: string,
  init?: RequestInit & { query?: Query },
): Promise<T> {
  const url = apiUrl(cfg, path, init?.query);

  let res: Response;
  try {
    res = await fetch(url, {
      ...init,
      headers: {
        'X-Namespace': cfg.namespace,
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init?.headers || {}),
      },
    });
  } catch (e) {
    if (isAbortError(e)) throw e;
    throw new ApiError(
      0,
      `Could not reach the server at ${cfg.baseUrl}. Check your connection, the API URL, and that the server allows requests from this site (CORS).`,
    );
  }

  const text = await res.text();
  if (!res.ok) {
    let msg = text;
    try {
      const parsed = JSON.parse(text);
      if (parsed?.error) msg = typeof parsed.error === 'string' ? parsed.error : JSON.stringify(parsed.error);
    } catch {
      /* plain-text error from server */
    }
    throw new ApiError(res.status, msg || res.statusText || 'No details provided');
  }

  try {
    return (text ? JSON.parse(text) : null) as T;
  } catch {
    throw new ApiError(res.status, 'The server sent a response that could not be read.');
  }
}

/** Server wraps successful list responses as { success: [...] }. */
function unwrap<T>(body: { success?: T[] | null } | null): T[] {
  return body?.success ?? [];
}

export function aggregationQuery(p: AggregationParams) {
  return {
    timezone: p.timezone,
    start_date: p.start_date,
    end_date: p.end_date,
    before: p.before,
    execution_status: p.execution_status,
    assignment_status: p.assignment_status,
    assigned_node: p.assigned_node?.map(String),
    queue_id: p.queue_id,
    id: p.id,
  };
}

export async function listRecurringTasks(
  cfg: ApiConfig,
  opts: RequestOptions = {},
): Promise<RecurringTask[]> {
  return unwrap(await request(cfg, '/task/recurring', { signal: opts.signal }));
}

export async function createRecurringTask(
  cfg: ApiConfig,
  input: CreateRecurringTaskInput,
): Promise<unknown> {
  return request(cfg, '/task/recurring', { method: 'POST', body: JSON.stringify(input) });
}

/** Creates one task execution (run now, or scheduled for a given time). */
export async function createTask(cfg: ApiConfig, input: CreateTaskInput): Promise<unknown> {
  return request(cfg, '/task', { method: 'POST', body: JSON.stringify(input) });
}

export async function listTaskExecutions(
  cfg: ApiConfig,
  filter: { queue_id?: string } = {},
  opts: RequestOptions = {},
): Promise<TaskExecution[]> {
  return unwrap(
    await request(cfg, '/task', { query: { queue_id: filter.queue_id }, signal: opts.signal }),
  );
}

/** Retries a completed task (POST /task/retry, same payload as cancel). */
export async function retryTaskExecution(cfg: ApiConfig, task: TaskExecution): Promise<unknown> {
  return request(cfg, '/task/retry', { method: 'POST', body: JSON.stringify(task) });
}

/** Why a task cannot be retried now, or null when it can. */
export function retryBlockedReason(t: TaskExecution): string | null {
  if (t.status === 'SUCCEED') return 'Already succeeded';
  if (!['CANCELLED', 'FAILED'].includes(t.status)) return 'Not yet completed';
  if (t.manual_retry_policy?.disabled) return 'Manual retry is disabled';
  return null;
}

/** Used when the person cancelling does not write a reason. */
export const DEFAULT_CANCEL_REASON = 'Cancelled from the web UI';

export async function cancelTaskExecution(
  cfg: ApiConfig,
  task: TaskExecution,
  reason?: string,
): Promise<unknown> {
  // Always send a reason, so the server never stores a cancellation without one.
  const cancel_reason = reason?.trim() || DEFAULT_CANCEL_REASON;
  return request(cfg, '/task/cancel', {
    method: 'POST',
    body: JSON.stringify({
      ...task,
      status: 'CANCELLED',
      cancel_reason,
    }),
  });
}

export async function getDailyCount(
  cfg: ApiConfig,
  p: AggregationParams,
  opts: RequestOptions = {},
): Promise<DailyCount[]> {
  return unwrap(
    await request(cfg, '/task/daily', { query: aggregationQuery(p), signal: opts.signal }),
  );
}

export async function getHourlyCount(
  cfg: ApiConfig,
  p: AggregationParams,
  opts: RequestOptions = {},
): Promise<HourlyCount[]> {
  return unwrap(
    await request(cfg, '/task/hourly', { query: aggregationQuery(p), signal: opts.signal }),
  );
}

export async function listWorkers(cfg: ApiConfig, opts: RequestOptions = {}): Promise<Worker[]> {
  return unwrap(await request(cfg, '/worker', { signal: opts.signal }));
}

/**
 * One task execution by id (GET /task?queue_id=…&id=…) — much cheaper than loading the whole list.
 * The server needs the queue id together with the id. If it ignores `id` and returns the queue's
 * tasks, the right one is picked out here. Resolves to null when it does not exist (404 / not in
 * the response).
 */
export async function getTaskExecution(
  cfg: ApiConfig,
  queueId: string,
  id: string,
  opts: RequestOptions = {},
): Promise<TaskExecution | null> {
  try {
    const body = await request<{ success?: TaskExecution[] | TaskExecution | null } | null>(
      cfg,
      '/task',
      { query: { queue_id: queueId, id }, signal: opts.signal },
    );
    const s = body?.success;
    const list = Array.isArray(s) ? s : s ? [s] : [];
    return list.find((t) => t.id === id) ?? null;
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return null;
    throw e;
  }
}
