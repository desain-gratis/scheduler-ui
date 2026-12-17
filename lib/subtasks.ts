import { TaskExecution } from '@/types/scheduler';

/**
 * Parent/child tasks. A parent has many children (`retry_ids`), a child has one parent
 * (`parent_id`). For now children only exist for retries, and the server names them
 * "<parent id>/<n>".
 */

/** A root task has no parent (parent_id is empty, null or missing). */
export function isRootTask(t: Pick<TaskExecution, 'parent_id'>): boolean {
  return !t.parent_id;
}

/** "#1" for "<parent>/1"; the full id when it does not look like a child id. */
export function subtaskLabel(id: string): string {
  const i = id.lastIndexOf('/');
  return i >= 0 && i < id.length - 1 ? `#${id.slice(i + 1)}` : id;
}

/** Retry (subtask) ids in natural order (#1, #2, …, #10). */
export function sortedRetryIds(t: Pick<TaskExecution, 'retry_ids'>): string[] {
  return [...(t.retry_ids ?? [])].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}
