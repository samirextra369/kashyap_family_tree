import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { EventAudienceScope, Role } from '@kashyap/contracts';
import { randomUUID } from 'crypto';
import * as request from 'supertest';
import { AppModule } from '../src/app.module';
import { DatabaseService } from '../src/database/database.service';
import { SessionRepository } from '../src/database/repositories/session.repository';
import { UserRepository } from '../src/database/repositories/user.repository';
import { getJwtSecret, JWT_ALGORITHM, JWT_AUDIENCE, JWT_ISSUER } from '../src/modules/auth/auth.constants';
import { assertDatabaseIsolation, createDisposableDatabase, DisposableDatabase } from './helpers/disposable-db';

interface FixtureUser {
  id: string;
  token: string;
  personId: string | null;
}

describe('E4-6 Unlinked organizer family-scope publish guard (G-11, AC-EVT-02-2)', () => {
  let iso: DisposableDatabase;
  let app: INestApplication;
  let db: DatabaseService;
  let users: UserRepository;
  let sessions: SessionRepository;
  let jwt: JwtService;
  let branchId: string;

  let unlinkedMember: FixtureUser;
  let unlinkedBranchAdmin: FixtureUser;
  let archivedPersonOrganizer: FixtureUser;
  let linkedOrganizer: FixtureUser;
  let invitee: FixtureUser;

  const auth = (user: FixtureUser) => ({ Authorization: `Bearer ${user.token}` });
  const futureIso = () => new Date(Date.now() + 86400_000 * 3).toISOString();

  async function createAccount(
    phone: string,
    role: Role,
    options: { linked?: boolean; archived?: boolean; name?: string } = {},
  ): Promise<FixtureUser> {
    const u = await users.findOrCreateByPhone(phone);
    await users.setPhoneVerified(u.id, true);
    await users.assignRole(u.id, role, branchId);
    let personId: string | null = null;
    if (options.linked) {
      personId = (
        await db.query<{ id: string }>(
          `INSERT INTO persons(gender, living_status, generation, branch_id, birth_year_bs, is_claimed, claimed_user_id, is_archived)
           VALUES('MALE', 'LIVING', 3, $1, 2040, TRUE, $2, $3) RETURNING id`,
          [branchId, u.id, Boolean(options.archived)],
        )
      ).rows[0].id;
      await db.query(
        `INSERT INTO person_names(person_id, language, first_name, last_name, full_name, is_primary)
         VALUES($1, 'en', 'Fictional', 'Organizer', $2, TRUE)`,
        [personId, options.name ?? 'Fictional Organizer'],
      );
      await db.query('UPDATE user_accounts SET person_id = $2 WHERE id = $1', [u.id, personId]);
    }
    const session = await sessions.createSession({
      userId: u.id,
      refreshTokenHash: randomUUID(),
      devicePlatform: 'WEB',
      ipAddress: '127.0.0.1',
      userAgent: 'e4-6-unlinked-organizer-fixture',
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const token = jwt.sign(
      { sub: u.id, sid: session.id, phoneNumber: phone, tokenType: 'access' },
      { secret: getJwtSecret(), issuer: JWT_ISSUER, audience: JWT_AUDIENCE, algorithm: JWT_ALGORITHM },
    );
    return { id: u.id, token, personId };
  }

  beforeAll(async () => {
    iso = await createDisposableDatabase('calendar_unlinked_org');
    await assertDatabaseIsolation(iso.client, iso.dbName);
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();

    db = moduleRef.get(DatabaseService);
    users = moduleRef.get(UserRepository);
    sessions = moduleRef.get(SessionRepository);
    jwt = moduleRef.get(JwtService);
    await assertDatabaseIsolation(db, iso.dbName);

    branchId = (
      await db.query<{ id: string }>(
        `INSERT INTO branches(code, name_nepali, name_english)
         VALUES('CAL_UNLINKED', 'परीक्षण', 'Fictional Unlinked Branch') RETURNING id`,
      )
    ).rows[0].id;

    unlinkedMember = await createAccount('+9779847700001', Role.REGISTERED_USER);
    unlinkedBranchAdmin = await createAccount('+9779847700002', Role.BRANCH_ADMIN);
    archivedPersonOrganizer = await createAccount('+9779847700003', Role.VERIFIED_MEMBER, {
      linked: true,
      archived: true,
      name: 'Fictional Archived',
    });
    linkedOrganizer = await createAccount('+9779847700004', Role.VERIFIED_MEMBER, {
      linked: true,
      name: 'Fictional Linked Organizer',
    });
    invitee = await createAccount('+9779847700005', Role.VERIFIED_MEMBER, {
      linked: true,
      name: 'Fictional Invitee',
    });
  }, 60_000);

  afterAll(async () => {
    if (app) await app.close();
    if (iso) await iso.drop();
  });

  it('AC-EVT-02-2: returns 422 ORGANIZER_NOT_LINKED when an unlinked organizer attempts to publish family-scope events', async () => {
    const beforeCount = Number((await db.query<{ c: string }>('SELECT count(*) AS c FROM calendar_events')).rows[0].c);

    for (const actor of [unlinkedMember, unlinkedBranchAdmin, archivedPersonOrganizer]) {
      for (const audienceScope of [
        EventAudienceScope.FAMILY,
        EventAudienceScope.IMMEDIATE_FAMILY,
        EventAudienceScope.INVITED_ONLY,
      ]) {
        const res = await request(app.getHttpServer())
          .post('/calendar/events')
          .set(auth(actor))
          .send({
            title: 'Fictional family ceremony',
            eventType: 'KUL_PUJA',
            audienceScope,
            startsAt: futureIso(),
          })
          .expect(422);

        expect(res.body).toMatchObject({
          errorCode: 'ORGANIZER_NOT_LINKED',
          code: 'ORGANIZER_NOT_LINKED',
          message: 'Link to the family tree to invite relatives',
        });
        expect(JSON.stringify(res.body)).not.toContain('+977');
      }

      const previewRes = await request(app.getHttpServer())
        .post('/calendar/events/preview')
        .set(auth(actor))
        .send({
          audienceScope: EventAudienceScope.FAMILY,
          invitedUserIds: [],
        })
        .expect(422);
      expect(previewRes.body).toMatchObject({ errorCode: 'ORGANIZER_NOT_LINKED' });
    }

    const afterCount = Number((await db.query<{ c: string }>('SELECT count(*) AS c FROM calendar_events')).rows[0].c);
    expect(afterCount).toBe(beforeCount);
  });

  it('AC-EVT-02-2: allows unlinked users to create PRIVATE events, but blocks updating them to family scope until linked', async () => {
    const created = await request(app.getHttpServer())
      .post('/calendar/events')
      .set(auth(unlinkedMember))
      .send({
        title: 'Fictional personal reminder',
        eventType: 'GENERAL_EVENT',
        audienceScope: EventAudienceScope.PRIVATE,
        startsAt: futureIso(),
      })
      .expect(201);

    const patchRes = await request(app.getHttpServer())
      .patch(`/calendar/events/${created.body.id}`)
      .set(auth(unlinkedMember))
      .send({
        version: created.body.version,
        audienceScope: EventAudienceScope.FAMILY,
      })
      .expect(422);

    expect(patchRes.body).toMatchObject({
      errorCode: 'ORGANIZER_NOT_LINKED',
      code: 'ORGANIZER_NOT_LINKED',
      message: 'Link to the family tree to invite relatives',
    });
  });

  it('allows a linked organizer to publish family-scope events, and blocks again if their Person becomes archived', async () => {
    const familyCreated = await request(app.getHttpServer())
      .post('/calendar/events')
      .set(auth(linkedOrganizer))
      .send({
        title: 'Fictional linked family puja',
        eventType: 'KUL_PUJA',
        audienceScope: EventAudienceScope.FAMILY,
        startsAt: futureIso(),
        invitedUserIds: [invitee.id],
      })
      .expect(201);
    expect(familyCreated.body.audienceScope).toBe(EventAudienceScope.FAMILY);

    const immediateCreated = await request(app.getHttpServer())
      .post('/calendar/events')
      .set(auth(linkedOrganizer))
      .send({
        title: 'Fictional immediate family puja',
        eventType: 'GENERAL_EVENT',
        audienceScope: EventAudienceScope.IMMEDIATE_FAMILY,
        startsAt: futureIso(),
        invitedUserIds: [invitee.id],
      })
      .expect(201);
    expect(immediateCreated.body.audienceScope).toBe(EventAudienceScope.IMMEDIATE_FAMILY);

    await db.query('UPDATE persons SET is_archived = TRUE WHERE id = $1', [linkedOrganizer.personId]);
    try {
      const blocked = await request(app.getHttpServer())
        .post('/calendar/events')
        .set(auth(linkedOrganizer))
        .send({
          title: 'Fictional reverted organizer puja',
          eventType: 'KUL_PUJA',
          audienceScope: EventAudienceScope.FAMILY,
          startsAt: futureIso(),
        })
        .expect(422);
      expect(blocked.body).toMatchObject({ errorCode: 'ORGANIZER_NOT_LINKED' });
    } finally {
      await db.query('UPDATE persons SET is_archived = FALSE WHERE id = $1', [linkedOrganizer.personId]);
    }
  });
});
