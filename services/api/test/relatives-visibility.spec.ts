import { PrivacyEngineService, ViewerContext } from '../src/modules/genealogy/privacy/privacy-engine.service';
import { LiveKinshipReadService, KINSHIP_NODE_CAP } from '../src/modules/genealogy/privacy/kinship-read';
import { RelativesContextService } from '../src/modules/genealogy/privacy/relatives-context.service';
import { scopeExceeds } from '../src/modules/profile/minor-policy';
import { appendPersonVisibilityConditions } from '../src/database/repositories/person-visibility';
import { settingValue } from '../src/modules/application-settings/application-settings.catalog';
import { PersonDetailDto, Role } from '@kashyap/contracts';

// E3-7 / PRF-04 unit coverage. Fictional ids only.
const GITA = 'gita-id', ANIL = 'anil-id', BIKASH = 'bikash-id';
const engine = new PrivacyEngineService();
const detail = (privacy: Record<string, string>): PersonDetailDto => ({
  id: GITA, primaryNameNepali: 'गीता', primaryNameEnglish: 'Fictional Gita', gender: 'FEMALE', livingStatus: 'LIVING', generation: 3,
  birthYearBs: 2040, birthDateBs: '2040-01-05', birthDateAd: '1983-04-18', currentAddress: 'Fictional lane 7',
  occupation: 'Fictional baker', education: 'Fictional school', biography: 'Fictional biography', gotra: 'Kashyap',
  isClaimed: true, claimedByUserId: 'gita-user', isArchived: false, version: 1, names: [],
  privacy: { phoneVisibility: 'PRIVATE', addressVisibility: 'VERIFIED_COMMUNITY', dobVisibility: 'VERIFIED_COMMUNITY', profileVisibility: 'VERIFIED_COMMUNITY', ...privacy },
  parents: [], spouses: [], children: [],
} as unknown as PersonDetailDto);
const member = (extra: Partial<ViewerContext> = {}): ViewerContext => ({ userId: 'u', personId: ANIL, roles: [Role.VERIFIED_MEMBER], isVerifiedMember: true, ...extra });
const within = (max: number, distances: Record<string, number>): Partial<ViewerContext> => ({ relativesMaxDistance: max, kinshipDistances: new Map(Object.entries(distances)) });

describe('PrivacyEngineService RELATIVES level (AC-PRF-04-1, AC-PRF-04-4)', () => {
  it('omits the profile group (key absent, not null) beyond the max distance and keeps it within', () => {
    const near = engine.filterPersonDetail(detail({ profileVisibility: 'RELATIVES' }), member(within(4, { [GITA]: 4 })));
    expect(near.occupation).toBe('Fictional baker');
    const far = engine.filterPersonDetail(detail({ profileVisibility: 'RELATIVES' }), member({ personId: BIKASH, ...within(4, {}) }));
    const wire = JSON.parse(JSON.stringify(far));
    for (const key of ['occupation', 'education', 'biography', 'avatarUrl']) expect(wire).not.toHaveProperty(key);
  });
  it('fails closed without a kinship context (unlinked viewer, or a caller that did not load distances)', () => {
    expect(engine.filterPersonDetail(detail({ profileVisibility: 'RELATIVES' }), member()).occupation).toBeUndefined();
    expect(engine.filterPersonDetail(detail({ profileVisibility: 'RELATIVES' }), member({ personId: undefined, relativesMaxDistance: 4 })).occupation).toBeUndefined();
    expect(engine.filterPersonDetail(detail({ profileVisibility: 'RELATIVES' }), undefined).occupation).toBeUndefined();
  });
  it('lowering the max distance removes the field for the same graph (live comparison, AC-PRF-04-2)', () => {
    const distances = { [GITA]: 4 };
    expect(engine.filterPersonDetail(detail({ profileVisibility: 'RELATIVES' }), member(within(4, distances))).occupation).toBeDefined();
    expect(engine.filterPersonDetail(detail({ profileVisibility: 'RELATIVES' }), member(within(3, distances))).occupation).toBeUndefined();
  });
  it('lets self, immediate family and admins through regardless of distance', () => {
    const d = detail({ profileVisibility: 'RELATIVES' });
    expect(engine.filterPersonDetail(d, member({ userId: 'gita-user', personId: GITA })).occupation).toBeDefined();
    expect(engine.filterPersonDetail(d, member({ verifiedFamilyPersonIds: new Set([GITA]) })).occupation).toBeDefined();
    expect(engine.filterPersonDetail(d, { userId: 'a', roles: [Role.SUPER_ADMIN] }).occupation).toBeDefined();
  });
  it('gates address and date of birth at RELATIVES the same way, and also for deceased Persons', () => {
    const d = detail({ addressVisibility: 'RELATIVES', dobVisibility: 'RELATIVES' });
    const far = engine.filterPersonDetail(d, member(within(4, {})));
    expect(far.currentAddress).toBeUndefined();
    expect(far.birthDateAd).toBeUndefined();
    const near = engine.filterPersonDetail(d, member(within(4, { [GITA]: 2 })));
    expect(near.currentAddress).toBe('Fictional lane 7');
    const dead = engine.filterPersonDetail({ ...detail({ profileVisibility: 'RELATIVES' }), livingStatus: 'DECEASED' } as PersonDetailDto, member(within(4, {})));
    expect(dead.occupation).toBeUndefined();
  });
  it('lists the record for verified members and immediate family only, never by distance alone', () => {
    const rec = { id: GITA, profile_visibility: 'RELATIVES' as never, is_archived: false };
    expect(engine.isRecordVisible(rec, member())).toBe(true);
    expect(engine.isRecordVisible(rec, { userId: 'x', personId: ANIL, roles: [Role.REGISTERED_USER], ...within(4, { [GITA]: 1 }) })).toBe(false);
    expect(engine.isRecordVisible(rec, { userId: 'x', personId: ANIL, roles: [Role.REGISTERED_USER], verifiedFamilyPersonIds: new Set([GITA]) })).toBe(true);
    expect(engine.isRecordVisible(rec, undefined)).toBe(false);
  });
  it('never loosens existing levels', () => {
    const verifiedOnly = (v: string) => engine.isRecordVisible({ id: GITA, profile_visibility: v as never }, member());
    expect(verifiedOnly('PRIVATE')).toBe(false);
    expect(verifiedOnly('IMMEDIATE_FAMILY')).toBe(false);
    expect(verifiedOnly('VERIFIED_COMMUNITY')).toBe(true);
  });
});

describe('RELATIVES ordering and validation lists', () => {
  it('slots between IMMEDIATE_FAMILY and VERIFIED_COMMUNITY for the minor lock (E1-2)', () => {
    expect(scopeExceeds('RELATIVES', 'IMMEDIATE_FAMILY')).toBe(true);
    expect(scopeExceeds('RELATIVES', 'PRIVATE')).toBe(true);
    expect(scopeExceeds('IMMEDIATE_FAMILY', 'RELATIVES')).toBe(false);
    expect(scopeExceeds('VERIFIED_COMMUNITY', 'RELATIVES')).toBe(true);
    expect(scopeExceeds('RELATIVES', 'RELATIVES')).toBe(false);
  });
  it('accepts 1..12 for the distance setting and nothing else', () => {
    expect(settingValue('visibility.relatives_max_distance', 4)).toBe(4);
    expect(settingValue('visibility.relatives_max_distance', 12)).toBe(12);
    for (const bad of [0, 13, 1.5, '4', null]) expect(() => settingValue('visibility.relatives_max_distance', bad)).toThrow();
  });
  it('search SQL lists RELATIVES records for verified members only, and for family via verified edges', () => {
    const verified: string[] = [];
    appendPersonVisibilityConditions({ userId: 'u', personId: ANIL, roles: ['VERIFIED_MEMBER'], isVerifiedMember: true }, [], verified);
    expect(verified.join(' ')).toContain("'RELATIVES'");
    const unverified: string[] = [];
    appendPersonVisibilityConditions({ userId: 'u', roles: [], isVerifiedMember: false }, [], unverified);
    expect(unverified.join(' ')).not.toContain('RELATIVES');
    const family: string[] = [];
    appendPersonVisibilityConditions({ userId: 'u', personId: ANIL, roles: [], isVerifiedMember: false }, [], family);
    expect(family.join(' ')).toMatch(/profile_visibility IN \('IMMEDIATE_FAMILY', 'RELATIVES'\)/);
  });
});

describe('KinshipReadPort live implementation and per-request context', () => {
  const make = (rows: Array<{ id: string; depth: number }> = []) => {
    const query = jest.fn().mockResolvedValue({ rows });
    return { query, port: new LiveKinshipReadService({ query } as never) };
  };
  it('runs no query for an unlinked viewer and reports infinity', async () => {
    const { query, port } = make();
    expect((await port.distancesFrom(undefined, 4)).size).toBe(0);
    expect(await port.distance(undefined, GITA, 4)).toBeNull();
    expect(query).not.toHaveBeenCalled();
  });
  it('walks once, over verified links only, bounded by depth and node cap', async () => {
    const { query, port } = make([{ id: ANIL, depth: 0 }, { id: GITA, depth: 4 }]);
    const map = await port.distancesFrom(ANIL, 4);
    expect(map.get(GITA)).toBe(4);
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toMatch(/WITH RECURSIVE/);
    expect(sql).toMatch(/confidence = 'VERIFIED'/);
    expect(sql).toMatch(/is_archived = FALSE/);
    expect(sql).toMatch(/w\.depth < \$2/);
    expect(params).toEqual([ANIL, 4, KINSHIP_NODE_CAP]);
    expect(await port.distance(ANIL, 'someone-else', 4)).toBeNull();
  });
  it('reads the setting and walks once per call, and caches nothing between calls', async () => {
    const distancesFrom = jest.fn().mockResolvedValue(new Map([[GITA, 4]]));
    const relativesMaxDistance = jest.fn().mockResolvedValueOnce(4).mockResolvedValueOnce(3);
    const ctx = new RelativesContextService({ distancesFrom, distance: jest.fn() }, { relativesMaxDistance } as never);
    const first = await ctx.withKinship(member());
    const second = await ctx.withKinship(member());
    expect([first?.relativesMaxDistance, second?.relativesMaxDistance]).toEqual([4, 3]);
    expect(distancesFrom).toHaveBeenCalledTimes(2);
    expect(distancesFrom).toHaveBeenNthCalledWith(1, ANIL, 4, undefined);
    expect(distancesFrom).toHaveBeenNthCalledWith(2, ANIL, 3, undefined);
    expect(await ctx.withKinship(member({ personId: undefined }))).toMatchObject({ personId: undefined });
    expect(distancesFrom).toHaveBeenCalledTimes(2);
  });
});
