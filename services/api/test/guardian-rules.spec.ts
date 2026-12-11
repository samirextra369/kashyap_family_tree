import { guardianEligibility, guardianEndReason, isUnderGuardianAge, widenedVisibilityFields } from '../src/modules/genealogy/guardian-rules';

// PRF-10: pure eligibility rules (fictional dates).
describe('guardian rules', () => {
  const today = '2026-12-11';
  const ok = { minorBirthDateAd: '2018-05-01', minorClaimedByAccount: false, hasVerifiedParentEdge: true, guardianBirthDateAd: '1985-01-01', guardianAccountUsable: true, today };

  it('under-16 is decided by day-precision date in NPT', () => {
    expect(isUnderGuardianAge('2010-12-12', today)).toBe(true);   // turns 16 tomorrow
    expect(isUnderGuardianAge('2010-12-11', today)).toBe(false);  // turned 16 today
    expect(isUnderGuardianAge(null, today)).toBeNull();
    expect(isUnderGuardianAge('2999-01-01', today)).toBeNull();
  });
  it('accepts a verified adult parent of an unclaimed under-16', () => expect(guardianEligibility(ok)).toBeNull());
  it.each([
    [{ hasVerifiedParentEdge: false }, 'NOT_VERIFIED_PARENT'],
    [{ minorBirthDateAd: '2000-01-01' }, 'PERSON_NOT_UNDER_16'],
    [{ minorBirthDateAd: null }, 'MINOR_AGE_UNKNOWN'],
    [{ minorClaimedByAccount: true }, 'MINOR_ALREADY_CLAIMED'],
    [{ guardianBirthDateAd: '2010-01-01' }, 'GUARDIAN_NOT_ADULT'],
    [{ guardianAccountUsable: false }, 'GUARDIAN_ACCOUNT_INACTIVE'],
  ])('refuses %j with %s', (patch, code) => expect(guardianEligibility({ ...ok, ...patch })).toBe(code));
  it('ends rights when the edge goes or the minor turns 16', () => {
    expect(guardianEndReason({ edgeStillVerified: true, minorBirthDateAd: '2018-05-01', today })).toBeNull();
    expect(guardianEndReason({ edgeStillVerified: false, minorBirthDateAd: '2018-05-01', today })).toBe('EDGE_REMOVED');
    expect(guardianEndReason({ edgeStillVerified: true, minorBirthDateAd: '2010-01-01', today })).toBe('MINOR_TURNED_16');
  });
  it('visibility: narrowing passes, widening and unknown scopes are refused', () => {
    expect(widenedVisibilityFields({ phoneVisibility: 'PRIVATE', profileVisibility: 'IMMEDIATE_FAMILY', dobVisibility: 'PRIVATE' })).toEqual([]);
    expect(widenedVisibilityFields({ phoneVisibility: 'RELATIVES', addressVisibility: 'IMMEDIATE_FAMILY', dobVisibility: 'RELATIVES', profileVisibility: 'PUBLIC' }))
      .toEqual(['phoneVisibility', 'addressVisibility', 'dobVisibility', 'profileVisibility']);
    expect(widenedVisibilityFields({ phoneVisibility: 'EVERYONE' })).toEqual(['phoneVisibility']);
  });
});
