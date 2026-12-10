import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as request from 'supertest';
import { randomUUID } from 'crypto';
import { AppModule } from '../src/app.module';
import { DatabaseService } from '../src/database/database.service';
import { UserRepository } from '../src/database/repositories/user.repository';
import { SessionRepository } from '../src/database/repositories/session.repository';
import { Role } from '@kashyap/contracts';
import { getJwtSecret, JWT_ALGORITHM, JWT_AUDIENCE, JWT_ISSUER } from '../src/modules/auth/auth.constants';
import { assertDatabaseIsolation, createDisposableDatabase, DisposableDatabase } from './helpers/disposable-db';

/**
 * KIN-04 / REL-FR-008/009: GET /genealogy/people/:id/path on PostgreSQL over HTTP. Fictional data only.
 *   Asha -> parent Bimal -> parent Chandra -> child Devi        (canonical, 3 hops)
 *   Asha -spouse- Sita, Sita -> parent Chandra                  (alternate, 3 hops)
 *   Esha: child of Devi only through an UNVERIFIED link         (no path)
 */
describe('KIN-04 kinship path (PostgreSQL/HTTP)', () => {
  let iso: DisposableDatabase, module: TestingModule, app: INestApplication, db: DatabaseService, users: UserRepository;
  let branch: string, otherBranch: string;
  const ids: Record<string, string> = {};
  const accounts: Record<string, { id: string; token: string }> = {};
  const server = () => app.getHttpServer();
  const auth = (who: string) => ({ Authorization: `Bearer ${accounts[who].token}` });
  const path = (who: string, target: string, query = '') => request(server()).get(`/genealogy/people/${ids[target]}/path${query}`).set(auth(who));
  let phoneSeq = 0;

  async function person(key: string, visibility = 'VERIFIED_COMMUNITY', branchId = branch): Promise<void> {
    const row = (await db.query(
      `INSERT INTO persons(branch_id,generation,birth_year_bs,profile_visibility) VALUES($1,3,2030,$2) RETURNING id`, [branchId, visibility],
    )).rows[0];
    await db.query("INSERT INTO person_names(person_id,language,first_name,last_name,full_name,is_primary) VALUES($1,'en','Fictional',$2,$3,true)", [row.id, key, `Fictional ${key}`]);
    ids[key] = row.id;
  }
  async function account(key: string, role: Role, linkedTo?: string, roleBranch = branch): Promise<void> {
    const u = await users.findOrCreateByPhone(`+97798477990${String(++phoneSeq).padStart(2, '0')}`);
    await users.setPhoneVerified(u.id, true);
    await users.assignRole(u.id, role, role === Role.SUPER_ADMIN ? undefined : roleBranch);
    if (linkedTo) {
      await db.query('UPDATE user_accounts SET person_id=$2 WHERE id=$1', [u.id, ids[linkedTo]]);
      await db.query('UPDATE persons SET is_claimed=true, claimed_user_id=$2 WHERE id=$1', [ids[linkedTo], u.id]);
    }
    const session = await module.get(SessionRepository).createSession({ userId: u.id, refreshTokenHash: randomUUID(), devicePlatform: 'WEB', ipAddress: '127.0.0.1', userAgent: 'kin-path-fixture', expiresAt: new Date(Date.now() + 3600000) });
    const token = module.get(JwtService).sign({ sub: u.id, sid: session.id, tokenType: 'access' }, { secret: getJwtSecret(), issuer: JWT_ISSUER, audience: JWT_AUDIENCE, algorithm: JWT_ALGORITHM });
    accounts[key] = { id: u.id, token };
  }
  const parent = (p: string, c: string, confidence = 'VERIFIED') => db.query('INSERT INTO parent_links(parent_id,child_id,confidence) VALUES($1,$2,$3)', [ids[p], ids[c], confidence]);

  beforeAll(async () => {
    iso = await createDisposableDatabase('kinpath');
    await assertDatabaseIsolation(iso.client, iso.dbName);
    module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    await app.init();
    db = module.get(DatabaseService);
    users = module.get(UserRepository);
    await assertDatabaseIsolation(db, iso.dbName);
    branch = (await db.query("INSERT INTO branches(code,name_nepali,name_english) VALUES('KP1','परीक्षण','Fictional path one') RETURNING id")).rows[0].id;
    otherBranch = (await db.query("INSERT INTO branches(code,name_nepali,name_english) VALUES('KP2','परीक्षण','Fictional path two') RETURNING id")).rows[0].id;
    for (const k of ['asha', 'bimal', 'chandra', 'devi', 'sita', 'esha', 'secret']) await person(k);
    await account('asha', Role.VERIFIED_MEMBER, 'asha');
    for (const k of ['adminP', 'branchAdminP', 'otherAdminP']) await person(k);
    await account('admin', Role.SUPER_ADMIN, 'adminP');
    await account('branchAdmin', Role.BRANCH_ADMIN, 'branchAdminP', branch);
    await account('otherAdmin', Role.BRANCH_ADMIN, 'otherAdminP', otherBranch);
    await account('unlinked', Role.VERIFIED_MEMBER);
    await parent('bimal', 'asha'); for (const k of ['adminP', 'branchAdminP', 'otherAdminP']) await parent('bimal', k); await parent('chandra', 'bimal'); await parent('chandra', 'devi'); await parent('chandra', 'sita');
    await db.query("INSERT INTO spouse_links(person_id,spouse_id,status,confidence) VALUES($1,$2,'CURRENT','VERIFIED')", [ids.asha, ids.sita]);
    await parent('devi', 'esha', 'PENDING');
    await parent('devi', 'secret');
  }, 120000);
  afterAll(async () => { if (app) await app.close(); if (iso) await iso.drop(); });
  afterEach(async () => {
    await db.query("UPDATE persons SET profile_visibility='VERIFIED_COMMUNITY', is_archived=false");
  });

  it('returns the canonical neutral path and no kinship terms', async () => {
    const res = await path('asha', 'devi').expect(200);
    expect(res.body.path).toEqual({
      nodes: [ids.asha, ids.bimal, ids.chandra, ids.devi].map((personId) => ({ personId })),
      steps: ['parent', 'parent', 'child'],
      hops: 3,
    });
    expect(res.body).not.toHaveProperty('alternates');
    const text = JSON.stringify(res.body).toLowerCase();
    for (const word of ['uncle', 'aunt', 'cousin', 'kaka', 'mama', 'nephew', 'niece', 'brother', 'sister', 'grand', 'sibling', 'in-law'])
      expect(text).not.toContain(word);
  });

  it('shows an invisible intermediate as a hidden placeholder with no id', async () => {
    await db.query("UPDATE persons SET profile_visibility='PRIVATE' WHERE id=$1", [ids.bimal]);
    const res = await path('asha', 'devi').expect(200);
    expect(res.body.path.nodes).toEqual([{ personId: ids.asha }, { hidden: true }, { personId: ids.chandra }, { personId: ids.devi }]);
    expect(JSON.stringify(res.body)).not.toContain(ids.bimal);
  });

  it('answers a neutral 404 when the target is not visible, unreachable over verified links, archived, or the viewer is unlinked', async () => {
    await db.query("UPDATE persons SET profile_visibility='PRIVATE' WHERE id=$1", [ids.secret]);
    const hidden = await path('asha', 'secret').expect(404);
    await path('asha', 'esha').expect(404); // only an UNVERIFIED link
    await path('unlinked', 'devi').expect(404);
    await request(server()).get('/genealogy/people/not-a-uuid/path').set(auth('asha')).expect(404);
    await request(server()).get(`/genealogy/people/${ids.devi}/path`).expect(401);
    const unreachable = await path('asha', 'esha').expect(404);
    expect(unreachable.body).toEqual(expect.objectContaining({ message: hidden.body.message }));
  });

  it('ignores an archived intermediate Person (no other route means 404)', async () => {
    await db.query('UPDATE persons SET is_archived=true WHERE id=$1', [ids.chandra]);
    await path('asha', 'devi').expect(404);
  });

  it('gives alternates to Super Admin and the branch admin only, and refuses them to a member and another branch admin', async () => {
    await path('asha', 'devi', '?alternates=true').expect(403);
    for (const who of ['admin', 'branchAdmin']) {
      const res = await path(who, 'devi', '?alternates=true').expect(200);
      expect(res.body.path.hops).toBe(3);
      expect(res.body.alternates).toHaveLength(1);
      expect(res.body.alternates[0]).toEqual({
        nodes: [ids[`${who}P`], ids.bimal, ids.asha, ids.sita, ids.chandra, ids.devi].map((personId) => ({ personId })),
        steps: ['parent', 'child', 'spouse', 'parent', 'child'],
        hops: 5,
      });
    }
    await path('otherAdmin', 'devi', '?alternates=true').expect(403);
    await path('admin', 'devi').expect(200);
  });
});
