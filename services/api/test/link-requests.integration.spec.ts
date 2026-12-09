import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test, TestingModule } from '@nestjs/testing';
import { Gender, LivingStatus, PrivacyVisibility, Role } from '@kashyap/contracts';
import { createHmac, randomUUID } from 'crypto';
import * as request from 'supertest';
import { AppModule } from '../src/app.module';
import { DatabaseService } from '../src/database/database.service';
import { PersonRepository } from '../src/database/repositories/person.repository';
import { SessionRepository } from '../src/database/repositories/session.repository';
import { UserRepository } from '../src/database/repositories/user.repository';
import { getJwtSecret, JWT_ALGORITHM, JWT_AUDIENCE, JWT_ISSUER } from '../src/modules/auth/auth.constants';
import { CalendarAudienceService } from '../src/modules/calendar/calendar-audience.service';
import { KinshipReadPort, LinkExpiryPollerService, LinkService } from '../src/modules/genealogy';
import { NotificationDispatcherService } from '../src/modules/notifications/notification-dispatcher.service';
import { assertDatabaseIsolation, createDisposableDatabase, DisposableDatabase } from './helpers/disposable-db';

describe('E3-3 Mutual-consent link requests (hosted integration)', () => {
  let isoDb: DisposableDatabase;
  let moduleRef: TestingModule;
  let app: INestApplication;
  let db: DatabaseService;
  let jwt: JwtService;
  let sessions: SessionRepository;
  let users: UserRepository;
  let persons: PersonRepository;
  let kinship: KinshipReadPort;
  let calendarAudience: CalendarAudienceService;
  let linkExpiryPoller: LinkExpiryPollerService;
  let dispatcher: NotificationDispatcherService;
  let linkService: LinkService;

  let branch1Id: string;
  let branch2Id: string;

  let hariAccountId: string;
  let hariPersonId: string;
  let hariToken: string;

  let anilAccountId: string;
  let anilPersonId: string;
  let anilToken: string;

  let gitaAccountId: string;
  let gitaPersonId: string;

  let raviAccountId: string;
  let raviToken: string;

  let mayaAccountId: string;
  let mayaToken: string;

  let noDobAccountId: string;
  let noDobToken: string;

  let outsiderAccountId: string;
  let outsiderPersonId: string;
  let outsiderToken: string;

  let unclaimedParentId: string;
  let privatePersonId: string;
  let farPersonId: string;

  const inviteHashKey = 'isolated-e3-3-access-invite-key-32';

  const tokenFor = async (accountId: string): Promise<string> => {
    const session = await sessions.createSession({
      userId: accountId,
      refreshTokenHash: randomUUID(),
      devicePlatform: 'web',
      ipAddress: '127.0.0.1',
      expiresAt: new Date(Date.now() + 3600_000),
    });
    return jwt.sign(
      { sub: accountId, sid: session.id, tokenType: 'access' },
      { secret: getJwtSecret(), issuer: JWT_ISSUER, audience: JWT_AUDIENCE, algorithm: JWT_ALGORITHM, expiresIn: '15m' },
    );
  };

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.MIN_AGE_ENFORCEMENT_ENABLED = 'false';
    process.env.ACCESS_INVITE_HASH_KEY = inviteHashKey;

    isoDb = await createDisposableDatabase('e3_3_links');
    await assertDatabaseIsolation(isoDb.client, isoDb.dbName);

    moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();

    db = moduleRef.get(DatabaseService);
    jwt = moduleRef.get(JwtService);
    sessions = moduleRef.get(SessionRepository);
    users = moduleRef.get(UserRepository);
    persons = moduleRef.get(PersonRepository);
    kinship = moduleRef.get(KinshipReadPort);
    calendarAudience = moduleRef.get(CalendarAudienceService);
    linkExpiryPoller = moduleRef.get(LinkExpiryPollerService);
    dispatcher = moduleRef.get(NotificationDispatcherService);
    linkService = moduleRef.get(LinkService);
    await assertDatabaseIsolation(db, isoDb.dbName);

    branch1Id = (
      await db.query<{ id: string }>(
        `INSERT INTO branches (name_nepali, name_english, code) VALUES ('कास्की (काल्पनिक)', 'Kaski (Fictional)', $1) RETURNING id`,
        ['KSK-' + randomUUID().slice(0, 8)],
      )
    ).rows[0].id;
    branch2Id = (
      await db.query<{ id: string }>(
        `INSERT INTO branches (name_nepali, name_english, code) VALUES ('तनहुँ (काल्पनिक)', 'Tanahun (Fictional)', $1) RETURNING id`,
        ['TNH-' + randomUUID().slice(0, 8)],
      )
    ).rows[0].id;

    const mkPerson = async (
      nameEn: string,
      opts: {
        branchId?: string;
        generation?: number;
        gender?: Gender;
        birthDateAd?: string;
        birthYearBs?: number;
        visibility?: PrivacyVisibility;
        claimedUserId?: string;
        occupation?: string;
      } = {},
    ) => {
      const p = await persons.createPerson(
        {
          branch_id: opts.branchId ?? branch1Id,
          generation: opts.generation ?? 3,
          gender: opts.gender ?? Gender.MALE,
          living_status: LivingStatus.LIVING,
          birth_date_ad: opts.birthDateAd,
          birth_year_bs: opts.birthYearBs,
          profile_visibility: opts.visibility ?? PrivacyVisibility.VERIFIED_COMMUNITY,
          occupation: opts.occupation,
          is_claimed: Boolean(opts.claimedUserId),
          claimed_user_id: opts.claimedUserId,
        },
        [
          {
            language: 'en',
            first_name: nameEn.split(' ')[0],
            last_name: nameEn.split(' ').slice(1).join(' ') || 'Adhikari',
            full_name: nameEn,
            is_primary: true,
          },
        ],
      );
      if (opts.claimedUserId) {
        await db.query('UPDATE user_accounts SET person_id = $1 WHERE id = $2', [p.id, opts.claimedUserId]);
      }
      return p.id;
    };

    const mkAccount = async (phone: string, opts: { dobAd?: string; fullName?: string; role?: Role; branchId?: string } = {}) => {
      const acct = await users.findOrCreateByPhone(phone);
      await users.setPhoneVerified(acct.id, true);
      if (opts.role) {
        await users.assignRole(acct.id, opts.role, opts.branchId ?? branch1Id);
      } else {
        await users.assignRole(acct.id, Role.REGISTERED_USER, null);
      }
      if (opts.dobAd && opts.fullName) {
        await db.query('UPDATE user_accounts SET unlinked_profile = $1 WHERE id = $2', [
          JSON.stringify({
            personalProfile: {
              fullName: opts.fullName,
              nameLanguage: 'en',
              birthDate: { calendar: 'AD', value: opts.dobAd },
            },
          }),
          acct.id,
        ]);
      }
      return acct.id;
    };

    hariAccountId = await mkAccount('+9779843000001', { role: Role.VERIFIED_MEMBER });
    hariPersonId = await mkPerson('Hari Adhikari', {
      generation: 2,
      gender: Gender.MALE,
      birthDateAd: '1950-01-15',
      birthYearBs: 2006,
      claimedUserId: hariAccountId,
    });
    hariToken = await tokenFor(hariAccountId);

    const ramAccountId = await mkAccount('+9779843000002', { role: Role.VERIFIED_MEMBER });
    const ramPersonId = await mkPerson('Ram Adhikari', {
      generation: 3,
      gender: Gender.MALE,
      birthDateAd: '1970-03-10',
      birthYearBs: 2026,
      claimedUserId: ramAccountId,
    });

    const shyamAccountId = await mkAccount('+9779843000003', { role: Role.VERIFIED_MEMBER });
    const shyamPersonId = await mkPerson('Shyam Adhikari', {
      generation: 3,
      gender: Gender.MALE,
      birthDateAd: '1972-04-12',
      birthYearBs: 2029,
      claimedUserId: shyamAccountId,
    });

    anilAccountId = await mkAccount('+9779843000004', { role: Role.VERIFIED_MEMBER });
    anilPersonId = await mkPerson('Anil Adhikari', {
      generation: 4,
      gender: Gender.MALE,
      birthDateAd: '1988-05-10',
      birthYearBs: 2045,
      claimedUserId: anilAccountId,
    });
    anilToken = await tokenFor(anilAccountId);

    gitaAccountId = await mkAccount('+9779843000005', { role: Role.VERIFIED_MEMBER });
    gitaPersonId = await mkPerson('Gita Adhikari', {
      generation: 4,
      gender: Gender.FEMALE,
      birthDateAd: '1992-06-15',
      birthYearBs: 2049,
      visibility: PrivacyVisibility.RELATIVES,
      occupation: 'Fictional Botanist',
      claimedUserId: gitaAccountId,
    });

    await db.query(
      `INSERT INTO parent_links (parent_id, child_id, parent_type, confidence)
       VALUES ($1, $2, 'BIOLOGICAL', 'VERIFIED'),
              ($1, $3, 'BIOLOGICAL', 'VERIFIED'),
              ($2, $4, 'BIOLOGICAL', 'VERIFIED'),
              ($3, $5, 'BIOLOGICAL', 'VERIFIED')`,
      [hariPersonId, ramPersonId, shyamPersonId, anilPersonId, gitaPersonId],
    );

    raviAccountId = await mkAccount('+9779843000006', { dobAd: '2007-05-10', fullName: 'Ravi Adhikari' });
    raviToken = await tokenFor(raviAccountId);

    // Give Ravi an access invite from Anil (distance 0 to Anil) so Ravi can see Anil via E3-2 scope.
    const raviInviteHash = createHmac('sha256', inviteHashKey).update('sms:+9779843000006').digest('hex');
    await db.query(
      `INSERT INTO access_invites (
         destination_hash, destination_hint, channel, issuer_kind, issuer_account_id, issuer_person_id,
         status, expires_at, used_by, used_at
       ) VALUES ($1, '+977******006', 'sms', 'member', $2, $3, 'used', NOW() + INTERVAL '10 days', $4, NOW())`,
      [raviInviteHash, anilAccountId, anilPersonId, raviAccountId],
    );

    mayaAccountId = await mkAccount('+9779843000007', { dobAd: '2010-08-01', fullName: 'Maya Adhikari' });
    mayaToken = await tokenFor(mayaAccountId);
    const mayaInviteHash = createHmac('sha256', inviteHashKey).update('sms:+9779843000007').digest('hex');
    await db.query(
      `INSERT INTO access_invites (
         destination_hash, destination_hint, channel, issuer_kind, issuer_account_id, issuer_person_id,
         status, expires_at, used_by, used_at
       ) VALUES ($1, '+977******007', 'sms', 'member', $2, $3, 'used', NOW() + INTERVAL '10 days', $4, NOW())`,
      [mayaInviteHash, anilAccountId, anilPersonId, mayaAccountId],
    );

    noDobAccountId = await mkAccount('+9779843000008');
    noDobToken = await tokenFor(noDobAccountId);
    const noDobInviteHash = createHmac('sha256', inviteHashKey).update('sms:+9779843000008').digest('hex');
    await db.query(
      `INSERT INTO access_invites (
         destination_hash, destination_hint, channel, issuer_kind, issuer_account_id, issuer_person_id,
         status, expires_at, used_by, used_at
       ) VALUES ($1, '+977******008', 'sms', 'member', $2, $3, 'used', NOW() + INTERVAL '10 days', $4, NOW())`,
      [noDobInviteHash, anilAccountId, anilPersonId, noDobAccountId],
    );

    outsiderAccountId = await mkAccount('+9779843000009', { role: Role.VERIFIED_MEMBER, branchId: branch2Id });
    outsiderPersonId = await mkPerson('Bikash Thapa', {
      branchId: branch2Id,
      generation: 3,
      gender: Gender.MALE,
      birthDateAd: '1985-01-01',
      claimedUserId: outsiderAccountId,
    });
    outsiderToken = await tokenFor(outsiderAccountId);

    unclaimedParentId = await mkPerson('Kamala Adhikari', {
      generation: 2,
      gender: Gender.FEMALE,
      birthDateAd: '1952-01-01',
      visibility: PrivacyVisibility.PUBLIC,
    });
    await db.query(
      `INSERT INTO parent_links (parent_id, child_id, parent_type, confidence)
       VALUES ($1, $2, 'BIOLOGICAL', 'VERIFIED')`,
      [unclaimedParentId, ramPersonId],
    );

    privatePersonId = await mkPerson('Secret Elder', {
      generation: 2,
      gender: Gender.MALE,
      birthDateAd: '1950-01-01',
      visibility: PrivacyVisibility.PRIVATE,
      claimedUserId: await mkAccount('+9779843000010', { role: Role.VERIFIED_MEMBER }),
    });

    // Person > 6 hops away from Anil (chain of 7 hops)
    let prev = outsiderPersonId;
    for (let i = 0; i < 7; i++) {
      const next = await mkPerson(`Chain Person ${i}`, {
        branchId: branch2Id,
        generation: 4 + i,
        birthDateAd: '1980-01-01',
      });
      await db.query(
        `INSERT INTO parent_links (parent_id, child_id, parent_type, confidence) VALUES ($1, $2, 'BIOLOGICAL', 'VERIFIED')`,
        [prev, next],
      );
      prev = next;
    }
    const farAcct = await mkAccount('+9779843000011', { role: Role.VERIFIED_MEMBER, branchId: branch2Id });
    farPersonId = await mkPerson('Far Relative', {
      branchId: branch2Id,
      generation: 11,
      birthDateAd: '1985-01-01',
      visibility: PrivacyVisibility.VERIFIED_COMMUNITY,
      claimedUserId: farAcct,
    });
    await db.query(
      `INSERT INTO parent_links (parent_id, child_id, parent_type, confidence) VALUES ($1, $2, 'BIOLOGICAL', 'VERIFIED')`,
      [prev, farPersonId],
    );
  }, 60_000);

  afterAll(async () => {
    if (app) await app.close();
    if (isoDb) await isoDb.drop();
  });

  it('rejects unauthenticated callers (401), minors even with age-gate off (403 MINOR_NOT_ALLOWED), and accounts with no DOB (422)', async () => {
    await request(app.getHttpServer()).post('/genealogy/link-requests').send({ targetPersonId: anilPersonId, relation: 'PARENT_OF_ME' }).expect(401);

    const minorRes = await request(app.getHttpServer())
      .post('/genealogy/link-requests')
      .set('Authorization', `Bearer ${mayaToken}`)
      .send({ targetPersonId: anilPersonId, relation: 'PARENT_OF_ME' })
      .expect(403);
    expect(minorRes.body.code ?? minorRes.body.errorCode).toBe('MINOR_NOT_ALLOWED');

    const noDobRes = await request(app.getHttpServer())
      .post('/genealogy/link-requests')
      .set('Authorization', `Bearer ${noDobToken}`)
      .send({ targetPersonId: anilPersonId, relation: 'PARENT_OF_ME' })
      .expect(422);
    expect(noDobRes.body.code ?? noDobRes.body.errorCode).toBe('DOB_REQUIRED');
  });

  it('AC-GEN-06-4: returns 422 PARENT_NOT_LINKED when parent side is unclaimed or unlinked caller proposes CHILD_OF_ME', async () => {
    const unclaimedRes = await request(app.getHttpServer())
      .post('/genealogy/link-requests')
      .set('Authorization', `Bearer ${raviToken}`)
      .send({ targetPersonId: unclaimedParentId, relation: 'PARENT_OF_ME' })
      .expect(422);
    expect(unclaimedRes.body.code ?? unclaimedRes.body.errorCode).toBe('PARENT_NOT_LINKED');

    const unlinkedParentRes = await request(app.getHttpServer())
      .post('/genealogy/link-requests')
      .set('Authorization', `Bearer ${raviToken}`)
      .send({ targetPersonId: anilPersonId, relation: 'CHILD_OF_ME' })
      .expect(422);
    expect(unlinkedParentRes.body.code ?? unlinkedParentRes.body.errorCode).toBe('PARENT_NOT_LINKED');
  });

  it('Invariant 6 (no enumeration): returns identical 404 for unknown UUID, PRIVATE target, and >6-hop unlinked target', async () => {
    const rUnknown = await request(app.getHttpServer())
      .post('/genealogy/link-requests')
      .set('Authorization', `Bearer ${raviToken}`)
      .send({ targetPersonId: randomUUID(), relation: 'PARENT_OF_ME' })
      .expect(404);

    const rPrivate = await request(app.getHttpServer())
      .post('/genealogy/link-requests')
      .set('Authorization', `Bearer ${raviToken}`)
      .send({ targetPersonId: privatePersonId, relation: 'PARENT_OF_ME' })
      .expect(404);

    const rFar = await request(app.getHttpServer())
      .post('/genealogy/link-requests')
      .set('Authorization', `Bearer ${raviToken}`)
      .send({ targetPersonId: farPersonId, relation: 'PARENT_OF_ME' })
      .expect(404);

    expect(rUnknown.body.statusCode).toBe(404);
    expect(rPrivate.body.statusCode).toBe(404);
    expect(rFar.body.statusCode).toBe(404);
    expect(rPrivate.body.message).toBe(rUnknown.body.message);
    expect(rFar.body.message).toBe(rUnknown.body.message);
  });

  it('AC-GEN-06-6: single acceptance stays half_accepted with no edge, audience ignored, and no RELATIVES visibility; decline/withdraw/404/409 work', async () => {
    const idempotencyKey = randomUUID();
    const createRes = await request(app.getHttpServer())
      .post('/genealogy/link-requests')
      .set('Authorization', `Bearer ${raviToken}`)
      .set('Idempotency-Key', idempotencyKey)
      .send({ targetPersonId: anilPersonId, relation: 'PARENT_OF_ME' })
      .expect(201);

    const reqId = createRes.body.id as string;
    expect(createRes.body.status).toBe('proposed');
    expect(createRes.body.parentPersonId).toBe(anilPersonId);
    expect(createRes.body.childAccountId).toBe(raviAccountId);
    expect(createRes.body.childPersonId).toBeNull();

    // Idempotent replay with same key returns same request
    const replayRes = await request(app.getHttpServer())
      .post('/genealogy/link-requests')
      .set('Authorization', `Bearer ${raviToken}`)
      .set('Idempotency-Key', idempotencyKey)
      .send({ targetPersonId: anilPersonId, relation: 'PARENT_OF_ME' })
      .expect(201);
    expect(replayRes.body.id).toBe(reqId);

    // Same key with different payload returns 409
    await request(app.getHttpServer())
      .post('/genealogy/link-requests')
      .set('Authorization', `Bearer ${raviToken}`)
      .set('Idempotency-Key', idempotencyKey)
      .send({ targetPersonId: hariPersonId, relation: 'PARENT_OF_ME' })
      .expect(409);

    // Non-party cannot see or act on the request (404)
    await request(app.getHttpServer())
      .post(`/genealogy/link-requests/${reqId}/accept`)
      .set('Authorization', `Bearer ${outsiderToken}`)
      .expect(404);

    // List mine (outgoing for Ravi, incoming for Anil)
    const raviMine = await request(app.getHttpServer())
      .get('/genealogy/link-requests')
      .set('Authorization', `Bearer ${raviToken}`)
      .expect(200);
    expect(raviMine.body.outgoing.some((r: { id: string }) => r.id === reqId)).toBe(true);

    const anilMine = await request(app.getHttpServer())
      .get('/genealogy/link-requests/mine')
      .set('Authorization', `Bearer ${anilToken}`)
      .expect(200);
    expect(anilMine.body.incoming.some((r: { id: string }) => r.id === reqId)).toBe(true);

    // First acceptance (Ravi accepts his own proposed request -> half_accepted)
    const accept1 = await request(app.getHttpServer())
      .post(`/genealogy/link-requests/${reqId}/accept`)
      .set('Authorization', `Bearer ${raviToken}`)
      .expect(200);
    expect(accept1.body.status).toBe('half_accepted');
    expect(accept1.body.childAcceptedAt).toBeTruthy();
    expect(accept1.body.parentAcceptedAt).toBeNull();

    // Double accept by same side returns 409
    await request(app.getHttpServer())
      .post(`/genealogy/link-requests/${reqId}/accept`)
      .set('Authorization', `Bearer ${raviToken}`)
      .expect(409);

    // Non-proposer withdraw returns 403
    await request(app.getHttpServer())
      .post(`/genealogy/link-requests/${reqId}/withdraw`)
      .set('Authorization', `Bearer ${anilToken}`)
      .expect(403);

    // AC-GEN-06-6: No edge exists, Ravi has no Person, audience ignores pair, Gita's RELATIVES occupation hidden
    const raviAcct = (await db.query<{ person_id: string | null }>('SELECT person_id FROM user_accounts WHERE id = $1', [raviAccountId])).rows[0];
    expect(raviAcct.person_id).toBeNull();
    const edges = await db.query('SELECT id FROM parent_links WHERE parent_id = $1', [anilPersonId]);
    expect(edges.rows).toHaveLength(0);
    expect((await kinship.distancesFrom(undefined, 4)).size).toBe(0);

    const resolvedAudience = await db.transaction((tx) =>
      calendarAudience.resolve(
        hariAccountId,
        { type: 'DESCENDANTS', ancestorPersonId: hariPersonId },
        'FAMILY',
        null,
        tx,
      ),
    );
    expect(resolvedAudience.recipients.some((r) => r.userId === raviAccountId)).toBe(false);

    const gitaRes = await request(app.getHttpServer())
      .get(`/genealogy/people/${gitaPersonId}`)
      .set('Authorization', `Bearer ${raviToken}`)
      .expect(403);
    expect(gitaRes.body.occupation).toBeUndefined();

    // Withdraw succeeds for proposer and blocks subsequent accept with 409
    const withdrawn = await request(app.getHttpServer())
      .post(`/genealogy/link-requests/${reqId}/withdraw`)
      .set('Authorization', `Bearer ${raviToken}`)
      .expect(200);
    expect(withdrawn.body.status).toBe('withdrawn');

    await request(app.getHttpServer())
      .post(`/genealogy/link-requests/${reqId}/accept`)
      .set('Authorization', `Bearer ${anilToken}`)
      .expect(409);

    // Decline flow: Anil proposes CHILD_OF_ME? Wait: Ravi is unlinked so Anil can't propose CHILD_OF_ME to unclaimed person,
    // so Ravi proposes again and Anil declines -> declined, subsequent accept returns 409.
    const toDecline = await request(app.getHttpServer())
      .post('/genealogy/link-requests')
      .set('Authorization', `Bearer ${raviToken}`)
      .send({ targetPersonId: anilPersonId, relation: 'PARENT_OF_ME' })
      .expect(201);
    const declined = await request(app.getHttpServer())
      .post(`/genealogy/link-requests/${toDecline.body.id}/decline`)
      .set('Authorization', `Bearer ${anilToken}`)
      .expect(200);
    expect(declined.body.status).toBe('declined');
    await request(app.getHttpServer())
      .post(`/genealogy/link-requests/${toDecline.body.id}/accept`)
      .set('Authorization', `Bearer ${raviToken}`)
      .expect(409);
  });

  it('AC-GEN-06-7: 14-day expiry poller transitions half_accepted to expired and sends neutral inbox items to both sides', async () => {
    const createRes = await request(app.getHttpServer())
      .post('/genealogy/link-requests')
      .set('Authorization', `Bearer ${raviToken}`)
      .send({ targetPersonId: anilPersonId, relation: 'PARENT_OF_ME' })
      .expect(201);
    const reqId = createRes.body.id as string;

    await request(app.getHttpServer())
      .post(`/genealogy/link-requests/${reqId}/accept`)
      .set('Authorization', `Bearer ${raviToken}`)
      .expect(200);

    // Before 14 days: poller does not expire it
    const tooEarly = await linkExpiryPoller.expireDueRequests(new Date(Date.now() + 13 * 86_400_000));
    expect(tooEarly).toBe(0);

    // At 14 days + 1s: poller expires it and delivers neutral inbox items to both sides
    const expiredCount = await linkExpiryPoller.expireDueRequests(new Date(Date.now() + 14 * 86_400_000 + 1000));
    expect(expiredCount).toBe(1);

    const row = (await db.query<{ status: string }>('SELECT status FROM link_requests WHERE id = $1', [reqId])).rows[0];
    expect(row.status).toBe('expired');

    const outbox = (
      await db.query<{ id: string; action: string }>(
        `SELECT id, action FROM audit_outbox WHERE entity_type = 'LINK_REQUEST' AND entity_id = $1 AND action = 'LINK_REQUEST_EXPIRED'`,
        [reqId],
      )
    ).rows[0];
    expect(outbox).toBeDefined();

    const inboxRows = (
      await db.query<{ recipient_user_id: string; message: string; destination: string }>(
        `SELECT recipient_user_id, message, destination FROM notification_inbox WHERE outbox_id = $1`,
        [outbox.id],
      )
    ).rows;
    expect(inboxRows.map((r) => r.recipient_user_id).sort()).toEqual([anilAccountId, raviAccountId].sort());
    for (const item of inboxRows) {
      expect(item.destination).toBe('/link-requests');
      expect(item.message).not.toContain('Ravi');
      expect(item.message).not.toContain('Anil');
    }

    // Replaying through NotificationDispatcherService is safe and produces zero duplicate inbox items
    await dispatcher.processRecord(outbox);
    const afterReplay = await db.query('SELECT id FROM notification_inbox WHERE outbox_id = $1', [outbox.id]);
    expect(afterReplay.rows).toHaveLength(2);
  });

  it('Invariant 6: enforces open (10) and daily (20) proposal rate limits with 429', async () => {
    const rateUser = await users.findOrCreateByPhone('+9779843000099');
    await users.setPhoneVerified(rateUser.id, true);
    await users.assignRole(rateUser.id, Role.REGISTERED_USER, null);
    await db.query('UPDATE user_accounts SET unlinked_profile = $1 WHERE id = $2', [
      JSON.stringify({
        personalProfile: {
          fullName: 'Rate Tester',
          nameLanguage: 'en',
          birthDate: { calendar: 'AD', value: '2007-01-01' },
        },
      }),
      rateUser.id,
    ]);
    const rateToken = await tokenFor(rateUser.id);

    // Create 10 linked public parent Persons and propose to all 10 -> 11th hits 429 open limit
    const parentIds: string[] = [];
    for (let i = 0; i < 11; i++) {
      const pAcct = await users.findOrCreateByPhone(`+9779843100${String(i).padStart(3, '0')}`);
      await users.setPhoneVerified(pAcct.id, true);
      await users.assignRole(pAcct.id, Role.VERIFIED_MEMBER, branch1Id);
      const p = await persons.createPerson(
        {
          branch_id: branch1Id,
          generation: 3,
          gender: Gender.MALE,
          living_status: LivingStatus.LIVING,
          birth_date_ad: '1980-01-01',
          profile_visibility: PrivacyVisibility.PUBLIC,
          is_claimed: true,
          claimed_user_id: pAcct.id,
        },
        [{ language: 'en', first_name: 'Parent', last_name: `N${i}`, full_name: `Parent N${i}`, is_primary: true }],
      );
      await db.query('UPDATE user_accounts SET person_id = $1 WHERE id = $2', [p.id, pAcct.id]);
      parentIds.push(p.id);
    }

    for (let i = 0; i < 10; i++) {
      await request(app.getHttpServer())
        .post('/genealogy/link-requests')
        .set('Authorization', `Bearer ${rateToken}`)
        .send({ targetPersonId: parentIds[i], relation: 'PARENT_OF_ME' })
        .expect(201);
    }

    const hitOpenLimit = await request(app.getHttpServer())
      .post('/genealogy/link-requests')
      .set('Authorization', `Bearer ${rateToken}`)
      .send({ targetPersonId: parentIds[10], relation: 'PARENT_OF_ME' })
      .expect(429);
    expect(hitOpenLimit.headers['retry-after']).toBeDefined();

    // Clean up open proposals (set withdrawn) and confirm 20/day limit also triggers 429
    await db.query(`UPDATE link_requests SET status = 'withdrawn' WHERE proposer_account_id = $1`, [rateUser.id]);
    for (let i = 0; i < 10; i++) {
      const r = await request(app.getHttpServer())
        .post('/genealogy/link-requests')
        .set('Authorization', `Bearer ${rateToken}`)
        .send({ targetPersonId: parentIds[i], relation: 'PARENT_OF_ME' })
        .expect(201);
      await linkService.withdraw({ id: rateUser.id, roles: [Role.REGISTERED_USER] } as never, r.body.id);
    }

    const hitDailyLimit = await request(app.getHttpServer())
      .post('/genealogy/link-requests')
      .set('Authorization', `Bearer ${rateToken}`)
      .send({ targetPersonId: parentIds[10], relation: 'PARENT_OF_ME' })
      .expect(429);
    expect(hitDailyLimit.headers['retry-after']).toBeDefined();
  });
});
