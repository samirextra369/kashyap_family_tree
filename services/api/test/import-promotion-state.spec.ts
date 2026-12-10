import { ConflictException, ForbiddenException } from '@nestjs/common';
import {
  assertSeparatePeople, isPromotionAllowed, nextPromotionState, rollbackWindowOpen, ROLLBACK_WINDOW_DAYS, StoredPromotionState,
} from '../src/modules/genealogy-import/import-promotion-state';

describe('Genealogy import promotion state machine (GEN-14)', () => {
  it('walks review -> approve -> promote -> rollback in order', () => {
    expect(nextPromotionState(null, 'REVIEW')).toBe('STEWARD_REVIEWED');
    expect(nextPromotionState('STEWARD_REVIEWED', 'APPROVE')).toBe('APPROVED');
    expect(nextPromotionState('APPROVED', 'PROMOTE')).toBe('PROMOTED');
    expect(nextPromotionState('PROMOTED', 'ROLLBACK')).toBe('ROLLED_BACK');
  });

  it('allows a new review before promotion, which resets approval', () => {
    expect(nextPromotionState('STEWARD_REVIEWED', 'REVIEW')).toBe('STEWARD_REVIEWED');
    expect(nextPromotionState('APPROVED', 'REVIEW')).toBe('STEWARD_REVIEWED');
  });

  it('cannot skip a step', () => {
    expect(() => nextPromotionState(null, 'APPROVE')).toThrow(ConflictException);
    expect(() => nextPromotionState(null, 'PROMOTE')).toThrow(ConflictException);
    expect(() => nextPromotionState('STEWARD_REVIEWED', 'PROMOTE')).toThrow(ConflictException);
    expect(() => nextPromotionState('APPROVED', 'ROLLBACK')).toThrow(ConflictException);
    expect(() => nextPromotionState(null, 'ROLLBACK')).toThrow(ConflictException);
  });

  it('never promotes twice, including after rollback', () => {
    for (const s of ['PROMOTED', 'ROLLED_BACK'] as StoredPromotionState[]) {
      expect(() => nextPromotionState(s, 'PROMOTE')).toThrow('already been promoted');
      expect(() => nextPromotionState(s, 'REVIEW')).toThrow(ConflictException);
      expect(() => nextPromotionState(s, 'APPROVE')).toThrow(ConflictException);
    }
    expect(() => nextPromotionState('ROLLED_BACK', 'ROLLBACK')).toThrow(ConflictException);
  });

  it('dual approval: the steward cannot approve their own review, with a neutral message', () => {
    expect(() => assertSeparatePeople('u1', 'u1')).toThrow(ForbiddenException);
    expect(() => assertSeparatePeople('u1', 'u1')).toThrow('A different person must approve this batch');
    expect(() => assertSeparatePeople('u1', 'u2')).not.toThrow();
  });

  it('promotionAllowed is true only with approval, a current passing run, and the switch on', () => {
    const base = { state: 'APPROVED' as StoredPromotionState, switchOn: true, reviewedRunIsCurrentAndPassed: true };
    expect(isPromotionAllowed(base)).toBe(true);
    expect(isPromotionAllowed({ ...base, switchOn: false })).toBe(false);
    expect(isPromotionAllowed({ ...base, reviewedRunIsCurrentAndPassed: false })).toBe(false);
    for (const state of [null, 'STEWARD_REVIEWED', 'PROMOTED', 'ROLLED_BACK'] as const) expect(isPromotionAllowed({ ...base, state })).toBe(false);
  });

  it('rollback window is 30 days and closes at the deadline', () => {
    expect(ROLLBACK_WINDOW_DAYS).toBe(30);
    const now = new Date('2026-01-31T00:00:00Z');
    expect(rollbackWindowOpen('2026-02-01T00:00:00Z', now)).toBe(true);
    expect(rollbackWindowOpen('2026-01-31T00:00:00Z', now)).toBe(false);
    expect(rollbackWindowOpen(null, now)).toBe(false);
  });
});
