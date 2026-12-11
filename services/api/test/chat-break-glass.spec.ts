import {
  BREAK_GLASS_ACCESS_HOURS, BREAK_GLASS_MAX_MESSAGES, accessExpiry, assertDifferentPerson, canTransition, clampLimit, effectiveStatus, mayRead, mayViewReason,
} from '../src/modules/chat/chat-break-glass-state';

describe('chat break-glass state rules', () => {
  const t0 = new Date('2026-12-01T00:00:00Z');
  it('gives a 24 hour window from approval', () => {
    expect(accessExpiry(t0).getTime() - t0.getTime()).toBe(BREAK_GLASS_ACCESS_HOURS * 3_600_000);
  });
  it('lapses approved windows and old pending requests', () => {
    const exp = accessExpiry(t0);
    expect(effectiveStatus({ status: 'approved', createdAt: t0, expiresAt: exp }, new Date(exp.getTime() - 1))).toBe('approved');
    expect(effectiveStatus({ status: 'approved', createdAt: t0, expiresAt: exp }, exp)).toBe('expired');
    expect(effectiveStatus({ status: 'requested', createdAt: t0, expiresAt: null }, new Date(t0.getTime() + 6 * 86_400_000))).toBe('requested');
    expect(effectiveStatus({ status: 'requested', createdAt: t0, expiresAt: null }, new Date(t0.getTime() + 7 * 86_400_000))).toBe('expired');
    expect(effectiveStatus({ status: 'closed', createdAt: t0, expiresAt: exp }, new Date(exp.getTime() + 1))).toBe('closed');
  });
  it('only decides pending requests and only reads or closes approved ones', () => {
    for (const s of ['approved', 'denied', 'expired', 'closed'] as const) {
      expect(canTransition(s, 'approve')).toBe(false);
      expect(canTransition(s, 'deny')).toBe(false);
    }
    expect(canTransition('requested', 'approve')).toBe(true);
    expect(canTransition('requested', 'deny')).toBe(true);
    expect(canTransition('requested', 'read')).toBe(false);
    expect(canTransition('approved', 'read')).toBe(true);
    expect(canTransition('approved', 'close')).toBe(true);
    for (const s of ['denied', 'expired', 'closed'] as const) { expect(canTransition(s, 'read')).toBe(false); expect(canTransition(s, 'close')).toBe(false); }
  });
  it('requires a different decider and limits readers to the two parties', () => {
    expect(() => assertDifferentPerson('a', 'a')).toThrow('different admin');
    expect(() => assertDifferentPerson('a', 'b')).not.toThrow();
    expect(mayRead('a', { requestedBy: 'a', approvedBy: 'b' })).toBe(true);
    expect(mayRead('b', { requestedBy: 'a', approvedBy: 'b' })).toBe(true);
    expect(mayRead('c', { requestedBy: 'a', approvedBy: 'b' })).toBe(false);
    expect(mayRead('b', { requestedBy: 'a', approvedBy: null })).toBe(false);
  });
  it('caps the page size at 200', () => {
    expect(clampLimit(undefined)).toBe(BREAK_GLASS_MAX_MESSAGES);
    expect(clampLimit(5000)).toBe(200);
    expect(clampLimit(0)).toBe(1);
    expect(clampLimit(10.9)).toBe(10);
  });
  it('shows the reason to Super Admins and the requester only', () => {
    expect(mayViewReason('x', true, 'a')).toBe(true);
    expect(mayViewReason('a', false, 'a')).toBe(true);
    expect(mayViewReason('c', false, 'a')).toBe(false);
  });
});
