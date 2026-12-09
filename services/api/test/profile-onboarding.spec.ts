import { validatePersonalProfile } from '../src/modules/profile/profile-onboarding';
import { ProfileService } from '../src/modules/profile/profile.service';

const valid = { fullName: '  Fictional Member  ', nameLanguage: 'en', birthDate: { calendar: 'AD', value: '2000-02-29' }, fatherName: 'Fictional Parent' };

describe('Self-reported personal profile validation', () => {
  const now = new Date('2026-12-01T18:14:59Z');
  it('preserves the original civil date and trims names without inventing translations', () => {
    expect(validatePersonalProfile(valid, now)).toEqual({ ...valid, fullName: 'Fictional Member' });
    expect(validatePersonalProfile({ ...valid, fullName: 'काल्पनिक सदस्य', nameLanguage: 'ne' }, now).fullName).toBe('काल्पनिक सदस्य');
  });
  it.each([
    {}, null, [], { ...valid, personId: 'not-authority' }, { ...valid, nameLanguage: 'fr' },
    { ...valid, fullName: '' }, { ...valid, fullName: 'X\u0000Y' }, { ...valid, fatherName: 14 },
    ...['2001-02-29', '2000-02-30', '2020-13-01', '2020-01-00', '0000-01-01', '2026-12', '2026-12-02', null].map(value => ({ ...valid, birthDate: { calendar: 'AD', value } })),
    { ...valid, birthDate: { calendar: 'AD', value: '2000-02-29', personId: 'other' } },
  ])('rejects malformed/incomplete/future data: %p', body => {
    expect(() => validatePersonalProfile(body, now)).toThrow();
  });
  it('uses Nepal midnight, allowing today only when that civil date has started in Nepal', () => {
    const body = { ...valid, birthDate: { calendar: 'AD', value: '2026-12-02' } };
    expect(() => validatePersonalProfile(body, now)).toThrow('future');
    expect(validatePersonalProfile(body, new Date('2026-12-01T18:15:00Z')).birthDate.value).toBe('2026-12-02');
  });
  it('does not infer BS conversion from unapproved calendar data', () => {
    expect(() => validatePersonalProfile({ ...valid, birthDate: { calendar: 'BS', value: '2056-01-01' } }, now)).toThrow('awaiting approved calendar data');
  });
});

describe('Personal profile account boundary', () => {
  const userId = '00000000-0000-4000-8000-000000000071';
  function fixture(overrides: any = {}) {
    const user: any = { id: userId, is_active: true, person_id: null, unlinked_profile: { occupation: 'Fictional profession' }, ...overrides };
    const query = jest.fn(async (sql: string, values?: any[]) => {
      if (sql.startsWith('SELECT * FROM user_accounts')) return { rows: [user] };
      if (sql.startsWith('UPDATE user_accounts')) { user.unlinked_profile = JSON.parse(values![0]); return { rows: [] }; }
      return { rows: [] };
    });
    const client = { query };
    const db = { transaction: jest.fn((run: any) => run(client)), query: jest.fn().mockResolvedValue({ rows: [] }) };
    const audit = { recordAuditIntent: jest.fn().mockResolvedValue({}) };
    const userRepo = { findById: jest.fn().mockImplementation(async () => user) };
    const personRepo = { findById: jest.fn(), findNamesByPersonId: jest.fn() };
    const service = new ProfileService(db as any, personRepo as any, {} as any, userRepo as any, audit as any, {} as any);
    return { service, user, query, client, db, audit, personRepo };
  }
  it('durably saves, rehydrates and retries without linking a Person or duplicating audit', async () => {
    const f = fixture();
    const result = await f.service.completePersonalProfile(userId, valid);
    expect(result.personalProfile).toEqual({ ...valid, fullName: 'Fictional Member' });
    expect(result.person.primaryNameEnglish).toBe('Fictional Member');
    expect(result.person.primaryNameNepali).toBe('');
    expect(result.onboarding).toEqual({ required: false, completed: true, familyStatus: 'UNLINKED' });
    expect(f.user.unlinked_profile.occupation).toBe('Fictional profession');
    expect(result.personId).toBeUndefined();
    expect(f.personRepo.findById).not.toHaveBeenCalled();
    expect(f.query.mock.calls[0][0]).toContain('FOR UPDATE');
    expect(f.audit.recordAuditIntent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'PERSONAL_PROFILE_COMPLETED', newValue: { completed: true, sourceCalendar: 'AD' },
    }), f.client);
    expect(JSON.stringify(f.audit.recordAuditIntent.mock.calls)).not.toContain('2000-02-29');
    await f.service.completePersonalProfile(userId, valid);
    expect(f.audit.recordAuditIntent).toHaveBeenCalledTimes(1);
    expect(f.query.mock.calls.filter(([sql]) => sql.startsWith('UPDATE user_accounts'))).toHaveLength(1);
  });
  it('reports required onboarding for untouched accounts, without inventing birth data', async () => {
    const f = fixture();
    const profile = await f.service.getMe(userId);
    expect(profile.onboarding).toEqual({ required: true, completed: false, familyStatus: 'UNLINKED' });
    expect(profile.personalProfile).toBeUndefined();
  });
  it('does not treat a malformed legacy object as completed, and normalizes PostgreSQL JSONB key order', async () => {
    const incomplete = fixture({ unlinked_profile: { personalProfile: {} } });
    expect((await incomplete.service.getMe(userId)).onboarding.completed).toBe(false);
    const profile = { fatherName: 'Fictional Parent', birthDate: { value: '2000-02-29', calendar: 'AD' }, nameLanguage: 'en', fullName: 'Fictional Member' };
    const retained = fixture({ unlinked_profile: { personalProfile: profile } });
    await retained.service.completePersonalProfile(userId, valid);
    expect(retained.audit.recordAuditIntent).not.toHaveBeenCalled();
  });
  it.each([{ person_id: 'canonical-person' }, { is_active: false }, { is_suspended: true }, { deleted_at: new Date() }])('rejects linked or inactive account mutations under the row lock: %p', async overrides => {
    const f = fixture(overrides);
    await expect(f.service.completePersonalProfile(userId, valid)).rejects.toMatchObject({ status: overrides.person_id ? 409 : 403 });
    expect(f.query.mock.calls.some(([sql]) => sql.startsWith('UPDATE'))).toBe(false);
    expect(f.audit.recordAuditIntent).not.toHaveBeenCalled();
  });
  it('does not acknowledge profile completion when durable audit fails', async () => {
    const f = fixture();
    f.audit.recordAuditIntent.mockRejectedValueOnce(new Error('Fictional audit outage'));
    await expect(f.service.completePersonalProfile(userId, valid)).rejects.toThrow('Fictional audit outage');
  });
});

describe('IAM-08 minimum age (D-07 switch)', () => {
  const dob = (value: string) => ({ ...valid, birthDate: { calendar: 'AD', value } });
  // 2026-12-02 00:00 NPT; still 2026-12-01 in UTC.
  const nptDay = new Date('2026-12-01T18:15:00Z');
  const beforeNptDay = new Date('2026-12-01T18:14:59Z');
  it('AC-IAM-08-1: 15 years 364 days old is rejected with AGE_BELOW_MINIMUM (422)', () => {
    try { validatePersonalProfile(dob('2010-12-03'), nptDay, 16); fail('should reject'); } catch (e: any) {
      expect(e.getStatus()).toBe(422);
      expect(e.getResponse()).toMatchObject({ code: 'AGE_BELOW_MINIMUM' });
      expect(JSON.stringify(e.getResponse())).not.toContain('2010');
    }
  });
  it('AC-IAM-08-2: exactly 16 today in NPT is accepted, including when UTC is still the day before', () => {
    expect(validatePersonalProfile(dob('2010-12-02'), nptDay, 16).birthDate.value).toBe('2010-12-02');
    expect(() => validatePersonalProfile(dob('2010-12-02'), beforeNptDay, 16)).toThrow('minimum age');
    expect(validatePersonalProfile(dob('2010-12-01'), beforeNptDay, 16).birthDate.value).toBe('2010-12-01');
  });
  it('treats a 29 February birthday as reached on 1 March in non-leap years', () => {
    const feb28 = new Date('2025-02-28T06:00:00Z'), mar1 = new Date('2025-03-01T06:00:00Z');
    expect(() => validatePersonalProfile(dob('2012-02-29'), feb28, 13)).toThrow('minimum age');
    expect(validatePersonalProfile(dob('2012-02-29'), mar1, 13).birthDate.value).toBe('2012-02-29');
    expect(validatePersonalProfile(dob('2008-02-29'), new Date('2024-02-29T06:00:00Z'), 16).birthDate.value).toBe('2008-02-29');
    expect(() => validatePersonalProfile(dob('2008-02-29'), new Date('2024-02-28T06:00:00Z'), 16)).toThrow('minimum age');
  });
  it('is off by default: under-age dates pass when no minimum is supplied', () => {
    expect(validatePersonalProfile(dob('2020-01-01'), nptDay).birthDate.value).toBe('2020-01-01');
  });
  it('still rejects BS birth dates with 503 when enforcement is on', () => {
    expect(() => validatePersonalProfile({ ...valid, birthDate: { calendar: 'BS', value: '2056-01-01' } }, nptDay, 16)).toThrow('awaiting approved calendar data');
  });
  describe('service wiring', () => {
    const userId = '00000000-0000-4000-8000-000000000072';
    function make(enabled: boolean) {
      const user: any = { id: userId, is_active: true, person_id: null, unlinked_profile: {} };
      const query = jest.fn(async (sql: string, values?: any[]) => {
        if (sql.startsWith('SELECT * FROM user_accounts')) return { rows: [user] };
        if (sql.includes('unlinked_profile = $1')) { user.unlinked_profile = JSON.parse(values![0]); return { rows: [] }; }
        return { rows: [] };
      });
      const db = { transaction: jest.fn((run: any) => run({ query })), query: jest.fn().mockResolvedValue({ rows: [] }) };
      const audit = { recordAuditIntent: jest.fn().mockResolvedValue({}) };
      const userRepo = { findById: jest.fn(async () => user) };
      const cfg = { minAge: { enforcementEnabled: enabled, years: 16 } } as any;
      const service = new ProfileService(db as any, {} as any, {} as any, userRepo as any, audit as any, {} as any,
        undefined, undefined, undefined, undefined, undefined, cfg);
      return { service, query, user };
    }
    const underage = dob(new Date(Date.now() - 10 * 365 * 86400000).toISOString().slice(0, 10));
    it('ON: rejects under-age without any write; accepts adult and sets min_age_attested_at', async () => {
      const f = make(true);
      await expect(f.service.completePersonalProfile(userId, underage)).rejects.toMatchObject({ status: 422 });
      expect(f.query).not.toHaveBeenCalled();
      await f.service.completePersonalProfile(userId, valid);
      expect(f.query.mock.calls.some(([sql]) => String(sql).includes('min_age_attested_at'))).toBe(true);
    });
    it('OFF: under-age is accepted and nothing is attested', async () => {
      const f = make(false);
      await f.service.completePersonalProfile(userId, underage);
      expect(f.query.mock.calls.some(([sql]) => String(sql).includes('min_age_attested_at'))).toBe(false);
    });
  });
});
