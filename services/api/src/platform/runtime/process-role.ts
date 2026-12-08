/**
 * Process role (backlog E0-3, review A-5).
 *
 *   ROLE=api     HTTP + chat socket only; no background loops.
 *   ROLE=worker  Background loops only (outbox, notifications, reminders, media); no HTTP.
 *   ROLE=all     Both in one process. Default, so a single laptop or small VM needs one process.
 *
 * Production at scale runs N x `api` + 1..n x `worker`. The loops are already safe to run on
 * several workers (leases and FOR UPDATE SKIP LOCKED), so scaling workers needs no code change.
 */
export type ProcessRole = 'api' | 'worker' | 'all';

export function processRole(env: NodeJS.ProcessEnv = process.env): ProcessRole {
  const role = env.ROLE?.trim();
  if (!role) return 'all';
  if (role === 'api' || role === 'worker' || role === 'all') return role;
  throw new Error('ROLE must be api, worker or all');
}

/** True when this process should run background loops. */
export const runsBackgroundJobs = (env: NodeJS.ProcessEnv = process.env): boolean => processRole(env) !== 'api';

/** Lifecycle reported by a loop that is intentionally left to the worker process. */
export const IN_WORKER_PROCESS = 'IN_WORKER_PROCESS' as const;
