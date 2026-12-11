import { validateMemorialPayload } from '../src/modules/genealogy/memorial';

describe('LIFE-03 memorial payload validation', () => {
  const TODAY = '2026-12-11';
  const ok = { deathDateAd: '2001-05-06', birthDateAd: '1930-01-02', deathTithi: { text: 'Example Tithi (fictional)', source: 'FAMILY_KNOWLEDGE' } };

  it('keeps the Tithi exactly as entered, trimmed, with its source', () => {
    const p = validateMemorialPayload({ ...ok, deathTithi: { text: '  Example Tithi (fictional) ', source: 'DOCUMENT', note: ' n ' } }, true, TODAY);
    expect(p.deathTithi).toEqual({ text: 'Example Tithi (fictional)', source: 'DOCUMENT', note: 'n' });
  });
  it('rejects death before birth and future dates', () => {
    expect(() => validateMemorialPayload({ birthDateAd: '2000-01-01', deathDateAd: '1999-01-01' }, true, TODAY)).toThrow();
    expect(() => validateMemorialPayload({ deathDateAd: '2030-01-01' }, true, TODAY)).toThrow();
  });
  it('rejects impossible calendar days and non-AD formats', () => {
    expect(() => validateMemorialPayload({ deathDateAd: '2001-02-30' }, true, TODAY)).toThrow();
    expect(() => validateMemorialPayload({ deathDateAd: '2058/01/02' }, true, TODAY)).toThrow();
  });
  it('rejects BS or computed fields, a bad source, and an over-long Tithi', () => {
    expect(() => validateMemorialPayload({ deathDateBs: '2058-01-01' }, true, TODAY)).toThrow(/not accepted/);
    expect(() => validateMemorialPayload({ deathTithi: { text: 'x', source: 'GUESS' } }, true, TODAY)).toThrow();
    expect(() => validateMemorialPayload({ deathTithi: { text: 'x'.repeat(101), source: 'OTHER' } }, true, TODAY)).toThrow();
    expect(() => validateMemorialPayload({ deathTithi: { text: '  ', source: 'OTHER' } }, true, TODAY)).toThrow();
    expect(() => validateMemorialPayload({ deathTithi: { text: 'x', source: 'OTHER', computed: true } }, true, TODAY)).toThrow();
  });
  it('allows a memorial with no dates and no Tithi (nothing is filled in)', () => {
    expect(validateMemorialPayload({}, true, TODAY)).toEqual({});
  });
  it('requires a person: an existing id or a named new person with a branch', () => {
    expect(() => validateMemorialPayload({}, false, TODAY)).toThrow();
    expect(() => validateMemorialPayload({ newPerson: { branchId: '11111111-1111-1111-1111-111111111111' } }, false, TODAY)).toThrow();
    expect(validateMemorialPayload({ newPerson: { primaryNameEnglish: 'Fictional Ancestor', branchId: '11111111-1111-1111-1111-111111111111' } }, false, TODAY).newPerson?.primaryNameEnglish).toBe('Fictional Ancestor');
    expect(() => validateMemorialPayload({ newPerson: { primaryNameEnglish: 'A', branchId: '11111111-1111-1111-1111-111111111111' } }, true, TODAY)).toThrow();
  });
});
