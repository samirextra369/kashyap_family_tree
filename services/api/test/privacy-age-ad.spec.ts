import { LivingStatus } from '@kashyap/contracts';
import { PrivacyEngineService } from '../src/modules/genealogy/privacy/privacy-engine.service';

// R0 blocker: members linked by mutual consent have an exact AD DOB but no BS year while BS
// conversion is gated (D-04). They were treated as minors and blocked from all chat.
describe('isMinorOrUncertainAge with an exact AD date of birth', () => {
  const privacy = new PrivacyEngineService();
  // 10 Dec 2026, 12:00 in Nepal
  const now = new Date('2026-12-10T06:15:00.000Z');
  const living = LivingStatus.LIVING;

  it('treats a 19-year-old with only an AD DOB as an adult (was: minor)', () => {
    expect(privacy.isMinorOrUncertainAge({ birth_date_ad: '2007-03-15', living_status: living }, now)).toBe(false);
  });

  it('keeps a 17-year-old with only an AD DOB protected', () => {
    expect(privacy.isMinorOrUncertainAge({ birth_date_ad: '2009-06-01', living_status: living }, now)).toBe(true);
  });

  it('counts the 18th birthday on the Nepal calendar day', () => {
    expect(privacy.isMinorOrUncertainAge({ birth_date_ad: '2008-12-10', living_status: living }, now)).toBe(false);
    expect(privacy.isMinorOrUncertainAge({ birth_date_ad: '2008-12-11', living_status: living }, now)).toBe(true);
    // 23:00 on 9 Dec UTC is already 10 Dec in Nepal
    expect(privacy.isMinorOrUncertainAge({ birth_date_ad: '2008-12-10', living_status: living }, new Date('2026-12-09T18:30:00.000Z'))).toBe(false);
  });

  it('accepts a node-pg local-midnight Date and the camelCase field', () => {
    expect(privacy.isMinorOrUncertainAge({ birth_date_ad: new Date(1990, 0, 2), living_status: living }, now)).toBe(false);
    expect(privacy.isMinorOrUncertainAge({ birthDateAd: '1990-01-02', living_status: living }, now)).toBe(false);
  });

  it('stays restrictive for missing, invalid or future AD dates', () => {
    for (const bad of [undefined, null, '', '2007-02-30', '07-03-2007', '2030-01-01']) {
      expect(privacy.isMinorOrUncertainAge({ birth_date_ad: bad as string | null | undefined, living_status: living }, now)).toBe(true);
    }
  });

  it('never overrides explicit protection, and an exact BS date still wins', () => {
    expect(privacy.isMinorOrUncertainAge({ birth_date_ad: '1980-01-01', is_minor_protected: true, living_status: living }, now)).toBe(true);
    // BS 2070 is about age 13 in BS 2083, so it stays protected even with a contradictory adult AD date.
    expect(privacy.isMinorOrUncertainAge({ birth_date_bs: '2070-01-01', birth_date_ad: '1980-01-01', living_status: living }, now)).toBe(true);
  });
});
