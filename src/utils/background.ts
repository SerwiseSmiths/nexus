import { waitUntil } from '@vercel/functions';
import { logger } from '@/utils/logger';

// Fire-and-forget side effects (notifications, realtime, re-assignment) that
// must never fail the request that triggered them. `Promise.resolve().then(fn)`
// (not a bare `fn()`) so a synchronous throw inside fn is caught here too.
//
// waitUntil keeps a Vercel invocation alive until the task settles — without
// it the function can be frozen as soon as the response is sent, silently
// dropping job-offer pushes started by the assignment sweep, a heartbeat or
// the duty switch. Outside Vercel it's a plain background promise.
//
// In-flight tasks are tracked so tests can wait for them before wiping
// tables (flushBackgroundTasks); each removes itself when done.
const pending = new Set<Promise<unknown>>();

export function runInBackground(label: string, fn: () => Promise<unknown>): void {
  const task: Promise<unknown> = Promise.resolve()
    .then(fn)
    .catch((err) => logger.error(`[${label}] Background task failed:`, err))
    .finally(() => pending.delete(task));
  pending.add(task);
  waitUntil(task);
}

// Resolves once every background task — including ones started by those
// tasks — has settled. Test helper.
export async function flushBackgroundTasks(): Promise<void> {
  while (pending.size > 0) {
    await Promise.allSettled([...pending]);
  }
}
