import { ConflictException, ForbiddenException } from '@nestjs/common';

/** Persisted workflow states. A batch with no row is NOT_STARTED. */
export type StoredPromotionState = 'STEWARD_REVIEWED' | 'APPROVED' | 'PROMOTED' | 'ROLLED_BACK';
export type PromotionAction = 'REVIEW' | 'APPROVE' | 'PROMOTE' | 'ROLLBACK';

export const ROLLBACK_WINDOW_DAYS = 30;

/**
 * Pure state machine for GEN-14. A new steward review is allowed until promotion and clears any approval,
 * so a changed validation always needs a fresh review and a fresh approval. PROMOTED and ROLLED_BACK
 * batches can never be promoted again.
 */
export function nextPromotionState(current: StoredPromotionState | null, action: PromotionAction): StoredPromotionState {
  if (action === 'REVIEW' && (current === null || current === 'STEWARD_REVIEWED' || current === 'APPROVED')) return 'STEWARD_REVIEWED';
  if (action === 'APPROVE' && current === 'STEWARD_REVIEWED') return 'APPROVED';
  if (action === 'PROMOTE' && current === 'APPROVED') return 'PROMOTED';
  if (action === 'ROLLBACK' && current === 'PROMOTED') return 'ROLLED_BACK';
  if (action === 'PROMOTE' && (current === 'PROMOTED' || current === 'ROLLED_BACK')) {
    throw new ConflictException('Batch has already been promoted');
  }
  throw new ConflictException('Action is not available in the current promotion state');
}

/** Dual approval: the person who reviewed as steward can never also approve. Neutral message on purpose. */
export function assertSeparatePeople(stewardId: string, approverId: string): void {
  if (stewardId === approverId) throw new ForbiddenException('A different person must approve this batch');
}

export function rollbackWindowOpen(deadline: Date | string | null, now: Date): boolean {
  return deadline !== null && new Date(deadline).getTime() > now.getTime();
}

export interface PromotionAllowedInput {
  state: StoredPromotionState | null;
  switchOn: boolean;
  /** True when the run that was reviewed is still the latest run and that run passed against the same source hash. */
  reviewedRunIsCurrentAndPassed: boolean;
}

/** True only when validation passed, both approvals are recorded, and the kill switch is on. */
export function isPromotionAllowed(input: PromotionAllowedInput): boolean {
  return input.switchOn && input.state === 'APPROVED' && input.reviewedRunIsCurrentAndPassed;
}
