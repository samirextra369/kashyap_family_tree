import { isMinor, turnedAdultSince, scopeExceeds, MinorPolicyService, todayInNepal } from '../src/modules/profile/minor-policy';

describe('E1-2 minor rules (IAM-08, PRF-10)', () => {
  it('is a minor the day before the 18th birthday and an adult on it', () => {
    expect(isMinor('2008-12-10', '2026-12-09')).toBe(true);
    expect(isMinor('2008-12-09', '2026-12-09')).toBe(false);
    expect(isMinor('2008-12-08', '2026-12-09')).toBe(false);
  });
  it('handles a 29 February birthday: 18 is reached on 1 March in a non-leap year', () => {
    expect(isMinor('2008-02-29', '2026-02-28')).toBe(true);
    expect(isMinor('2008-02-29', '2026-03-01')).toBe(false);
  });
  it('returns unknown (null) rather than guessing when there is no AD date or it is in the future', () => {
    expect(isMinor(null, '2026-12-09')).toBeNull();
    expect(isMinor(undefined, '2026-12-09')).toBeNull();
    expect(isMinor('2056-01-01', '2026-12-09')).toBeNull();
    expect(isMinor('not-a-date', '2026-12-09')).toBeNull();
  });
  it('uses the Nepal civil date', () => {
    expect(todayInNepal(new Date('2026-12-08T18:14:59Z'))).toBe('2026-12-08');
    expect(todayInNepal(new Date('2026-12-08T18:15:00Z'))).toBe('2026-12-09');
  });
  it('flags the turning-18 prompt only for someone who was a minor when they joined', () => {
    expect(turnedAdultSince('2008-12-08', '2026-12-05', '2026-12-09')).toBe(true);
    expect(turnedAdultSince('2008-12-10', '2026-12-05', '2026-12-09')).toBe(false); // still minor
    expect(turnedAdultSince('2000-01-01', '2026-12-05', '2026-12-09')).toBe(false); // joined as adult
    expect(turnedAdultSince(null, '2026-12-05', '2026-12-09')).toBe(false);
  });
  it('orders scopes from narrowest to widest', () => {
    expect(scopeExceeds('VERIFIED_COMMUNITY', 'IMMEDIATE_FAMILY')).toBe(true);
    expect(scopeExceeds('IMMEDIATE_FAMILY', 'IMMEDIATE_FAMILY')).toBe(false);
    expect(scopeExceeds('PRIVATE', 'PRIVATE')).toBe(false);
    expect(scopeExceeds('IMMEDIATE_FAMILY', 'PRIVATE')).toBe(true);
  });
  describe('MinorPolicyService', () => {
    const minorRow = { person_dob: new Date(Date.now() - 17 * 365 * 86400000).toISOString().slice(0, 10), unlinked_profile: {}, created_at: new Date() };
    const make = (enabled: boolean, row: unknown = minorRow) =>
      new MinorPolicyService({ query: jest.fn().mockResolvedValue({ rows: [row] }) } as never, { minAge: { enforcementEnabled: enabled, years: 16 } } as never);
    it('blocks a minor with 403 MINOR_NOT_ALLOWED when the switch is on', async () => {
      await expect(make(true).assertNotMinor('u')).rejects.toMatchObject({ status: 403, response: { code: 'MINOR_NOT_ALLOWED' } });
    });
    it('does nothing when the switch is off', async () => {
      await expect(make(false).assertNotMinor('u')).resolves.toBeUndefined();
    });
    it('isKnownMinor reports a minor even when the age switch is off (privacy exclusions)', async () => {
      await expect(make(false).isKnownMinor('u')).resolves.toBe(true);
      await expect(make(false).isMinorAccount('u')).resolves.toBe(false);
    });
    it('isKnownMinor is false for an adult or an unknown age', async () => {
      const adult = { person_dob: '1980-01-01', unlinked_profile: {}, created_at: new Date() };
      await expect(make(false, adult).isKnownMinor('u')).resolves.toBe(false);
      await expect(make(false, { person_dob: null, unlinked_profile: {}, created_at: new Date() }).isKnownMinor('u')).resolves.toBe(false);
    });
    it('does nothing for an unknown age', async () => {
      await expect(make(true, { person_dob: null, unlinked_profile: {}, created_at: new Date() }).assertNotMinor('u')).resolves.toBeUndefined();
    });
  });
});
