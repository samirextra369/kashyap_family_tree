import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as request from 'supertest';
import { randomUUID } from 'crypto';
import { AppModule } from '../src/app.module';
import { DatabaseService } from '../src/database/database.service';
import { UserRepository } from '../src/database/repositories/user.repository';
import { SessionRepository } from '../src/database/repositories/session.repository';
import { CalendarService } from '../src/modules/calendar/calendar.service';
import {
  CalendarEventDetailDto,
  CalendarEventRosterDto,
  CalendarEventRosterGroupDto,
  CalendarEventRosterPersonDto,
  EventAudienceScope,
  Role,
} from '@kashyap/contracts';
import { getJwtSecret, JWT_ALGORITHM, JWT_AUDIENCE, JWT_ISSUER } from '../src/modules/auth/auth.constants';
import { createDisposableDatabase, DisposableDatabase, assertDatabaseIsolation } from './helpers/disposable-db';

interface FixtureAccount {
  id: string;
  token: string;
  personId: string | null;
}

describe('Organizer individual RSVP roster (EVT-07, AC-EVT-07-3, AC-EVT-12-1)', () => {
  let iso: DisposableDatabase;
  let app: INestApplication;
  let db: DatabaseService;
  let calendar: CalendarService;
  let module: TestingModule;
  let branch: string;
  let otherBranch: string;
  let host: FixtureAccount;
  let hari: FixtureAccount;
  let anil: FixtureAccount;
  let sita: FixtureAccount;
  let outsider: FixtureAccount;
  let branchManager: FixtureAccount;
  let otherBranchManager: FixtureAccount;
  let superAdmin: FixtureAccount;
  let namelessAccount: FixtureAccount;
  let kamalaPersonId: string;
  let bishnuPersonId: string;
  let event: CalendarEventDetailDto;

  const auth = (user: FixtureAccount) => ({ Authorization: `Bearer ${user.token}` });

  async function createAccount(
    phone: string,
    fullName: string | null,
    options: { withPerson?: boolean; role?: Role; branchId?: string; email?: string } = {},
  ): Promise<FixtureAccount> {
    const u = await module.get(UserRepository).findOrCreateByPhone(phone);
    if (options.email) {
      await db.query(
        'INSERT INTO account_email_identities(user_id, email, verified_at) VALUES($1, $2, NOW()) ON CONFLICT DO NOTHING',
        [u.id, options.email],
      );
    }
    let personId: string | null = null;
    if (options.withPerson !== false) {
      personId = (
        await db.query(
          "INSERT INTO persons(gender,living_status,generation,branch_id,birth_year_bs,is_claimed,claimed_user_id) VALUES('MALE','LIVING',3,$1,2040,true,$2) RETURNING id",
          [options.branchId ?? branch, u.id],
        )
      ).rows[0].id;
      if (fullName !== null) {
        await db.query(
          "INSERT INTO person_names(person_id,language,first_name,last_name,full_name,is_primary) VALUES($1,'en','Fictional','Member',$2,true)",
          [personId, fullName],
        );
      }
      await db.query('UPDATE user_accounts SET person_id=$2 WHERE id=$1', [u.id, personId]);
      await module.get(UserRepository).assignRole(u.id, options.role ?? Role.VERIFIED_MEMBER, options.branchId ?? branch);
    }
    await db.query(
      'INSERT INTO notification_preferences(user_id,push_enabled,sms_enabled,email_enabled) VALUES($1,false,false,false) ON CONFLICT(user_id) DO NOTHING',
      [u.id],
    );
    const session = await module.get(SessionRepository).createSession({
      userId: u.id,
      refreshTokenHash: randomUUID(),
      devicePlatform: 'WEB',
      ipAddress: '127.0.0.1',
      userAgent: 'calendar-roster-fixture',
      expiresAt: new Date(Date.now() + 3600000),
    });
    const token = module.get(JwtService).sign(
      { sub: u.id, sid: session.id, phoneNumber: phone, tokenType: 'access' },
      { secret: getJwtSecret(), issuer: JWT_ISSUER, audience: JWT_AUDIENCE, algorithm: JWT_ALGORITHM },
    );
    return { id: u.id, token, personId };
  }

  beforeAll(async () => {
    iso = await createDisposableDatabase('calendar_roster');
    await assertDatabaseIsolation(iso.client, iso.dbName);
    module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    await app.init();
    db = module.get(DatabaseService);
    calendar = module.get(CalendarService);
    await assertDatabaseIsolation(db, iso.dbName);

    branch = (
      await db.query("INSERT INTO branches(code,name_nepali,name_english) VALUES('CAL_ROSTER','रोस्टर','Fictional Roster Branch') RETURNING id")
    ).rows[0].id;
    otherBranch = (
      await db.query("INSERT INTO branches(code,name_nepali,name_english) VALUES('CAL_OTHER','अन्य','Fictional Other Branch') RETURNING id")
    ).rows[0].id;

    host = await createAccount('+9779847555001', 'Fictional Host', { email: 'host.fictional@example.test' });
    hari = await createAccount('+9779847555002', 'Fictional Hari', { email: 'hari.fictional@example.test' });
    anil = await createAccount('+9779847555003', 'Fictional Anil', { email: 'anil.fictional@example.test' });
    sita = await createAccount('+9779847555004', 'Fictional Sita', { email: 'sita.fictional@example.test' });
    outsider = await createAccount('+9779847555005', 'Fictional Outsider', { branchId: otherBranch });
    branchManager = await createAccount('+9779847555006', 'Fictional Branch Manager', { role: Role.BRANCH_ADMIN, branchId: branch });
    otherBranchManager = await createAccount('+9779847555007', 'Fictional Other Manager', { role: Role.BRANCH_ADMIN, branchId: otherBranch });
    superAdmin = await createAccount('+9779847555008', 'Fictional Super Admin', { role: Role.SUPER_ADMIN, branchId: otherBranch });
    namelessAccount = await createAccount('+9779847555009', null);

    kamalaPersonId = (
      await db.query(
        "INSERT INTO persons(gender,living_status,generation,branch_id,birth_year_bs,is_claimed) VALUES('FEMALE','LIVING',1,$1,1985,false) RETURNING id",
        [branch],
      )
    ).rows[0].id;
    await db.query(
      "INSERT INTO person_names(person_id,language,first_name,last_name,full_name,is_primary) VALUES($1,'en','Fictional','Kamala','Fictional Kamala',true)",
      [kamalaPersonId],
    );

    bishnuPersonId = (
      await db.query(
        "INSERT INTO persons(gender,living_status,generation,branch_id,birth_year_bs,is_claimed) VALUES('MALE','LIVING',1,$1,1982,false) RETURNING id",
        [branch],
      )
    ).rows[0].id;

    await db.query("INSERT INTO spouse_links(person_id,spouse_id,status,confidence) VALUES($1,$2,'CURRENT','VERIFIED')", [
      hari.personId,
      kamalaPersonId,
    ]);

    event = await calendar.createEvent(host.id, {
      title: 'Fictional Dewali Gathering',
      eventType: 'KUL_PUJA',
      audienceScope: EventAudienceScope.BRANCH,
      branchId: branch,
      startsAt: new Date(Date.now() + 86400000 * 3).toISOString(),
      reminderOffsets: [60],
      invitedUserIds: [hari.id, anil.id, sita.id, namelessAccount.id],
    });
    await db.query("INSERT INTO event_invitations(event_id,invited_person_id,rsvp_status) VALUES($1,$2,'INVITED'),($1,$3,'INVITED')", [
      event.id,
      kamalaPersonId,
      bishnuPersonId,
    ]);
  }, 60000);

  afterAll(async () => {
    if (app) await app.close();
    if (iso) await iso.drop();
  });

  const getRoster = (user: FixtureAccount, targetId = event.id) =>
    request(app.getHttpServer()).get(`/calendar/events/${targetId}/roster`).set(auth(user));

  it('AC-EVT-07-3: returns organizer roster grouped into Going, Maybe, Not going, Awaiting with no-app markers and neutral Member fallback', async () => {
    await request(app.getHttpServer())
      .post(`/calendar/events/${event.id}/rsvp`)
      .set(auth(hari))
      .send({ response: 'GOING', note: 'Secret attendance note' })
      .expect(201);
    await request(app.getHttpServer())
      .post(`/calendar/events/${event.id}/rsvp`)
      .set(auth(anil))
      .send({ response: 'MAYBE' })
      .expect(201);
    await request(app.getHttpServer())
      .post(`/calendar/events/${event.id}/rsvp`)
      .set(auth(sita))
      .send({ response: 'DECLINED' })
      .expect(201);

    const res = await getRoster(host).expect(200);
    const body = res.body as CalendarEventRosterDto;
    expect(body.eventId).toBe(event.id);
    expect(body.counts).toEqual({
      going: 1,
      maybe: 1,
      declined: 1,
      notGoing: 1,
      awaiting: 3,
      total: 6,
    });

    expect(body.groups.map((g: CalendarEventRosterGroupDto) => ({ status: g.status, label: g.label, count: g.count }))).toEqual([
      { status: 'GOING', label: 'Going', count: 1 },
      { status: 'MAYBE', label: 'Maybe', count: 1 },
      { status: 'DECLINED', label: 'Not going', count: 1 },
      { status: 'INVITED', label: 'Awaiting', count: 3 },
    ]);

    expect(body.groups[0].people).toEqual([
      expect.objectContaining({
        personId: hari.personId,
        userId: hari.id,
        displayName: 'Fictional Hari',
        response: 'GOING',
        hasApp: true,
        marker: null,
        proxyBy: null,
        answeredByLabel: null,
      }),
    ]);
    expect(body.groups[1].people).toEqual([
      expect.objectContaining({
        personId: anil.personId,
        displayName: 'Fictional Anil',
        response: 'MAYBE',
        hasApp: true,
        marker: null,
      }),
    ]);
    expect(body.groups[2].people).toEqual([
      expect.objectContaining({
        personId: sita.personId,
        displayName: 'Fictional Sita',
        response: 'DECLINED',
        hasApp: true,
        marker: null,
      }),
    ]);

    const awaiting = body.groups[3].people;
    expect(awaiting).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          personId: kamalaPersonId,
          userId: null,
          displayName: 'Fictional Kamala',
          response: 'INVITED',
          hasApp: false,
          marker: 'no app',
          proxyBy: null,
          answeredByLabel: null,
        }),
        expect.objectContaining({
          personId: bishnuPersonId,
          userId: null,
          displayName: 'Member',
          response: 'INVITED',
          hasApp: false,
          marker: 'no app',
        }),
        expect.objectContaining({
          personId: namelessAccount.personId,
          userId: namelessAccount.id,
          displayName: 'Member',
          response: 'INVITED',
          hasApp: true,
          marker: null,
        }),
      ]),
    );

    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('+977');
    expect(serialized).not.toContain('@example.test');
    expect(serialized).not.toContain('Secret attendance note');
  });

  it('AC-EVT-12-1: shows answered by <name> for proxy responses and clears no-app marker and proxy attribution after account claim and override', async () => {
    await request(app.getHttpServer())
      .post(`/calendar/events/${event.id}/rsvp`)
      .set(auth(hari))
      .send({ response: 'GOING', onBehalfOfPersonId: kamalaPersonId })
      .expect(201);

    const proxied = (await getRoster(host).expect(200)).body as CalendarEventRosterDto;
    expect(proxied.counts).toMatchObject({ going: 2, maybe: 1, declined: 1, notGoing: 1, awaiting: 2, total: 6 });
    const kamalaProxied = proxied.groups[0].people.find((p: CalendarEventRosterPersonDto) => p.personId === kamalaPersonId);
    expect(kamalaProxied).toMatchObject({
      personId: kamalaPersonId,
      userId: null,
      displayName: 'Fictional Kamala',
      response: 'GOING',
      hasApp: false,
      marker: 'no app',
      proxyBy: hari.id,
      proxyByName: 'Fictional Hari',
      answeredByLabel: 'answered by Fictional Hari',
    });

    const kamalaAccount = await createAccount('+9779847555010', 'Fictional Kamala', { withPerson: false });
    await module.get(UserRepository).assignRole(kamalaAccount.id, Role.VERIFIED_MEMBER, branch);
    await db.query('UPDATE user_accounts SET person_id=$2 WHERE id=$1', [kamalaAccount.id, kamalaPersonId]);
    await db.query('UPDATE persons SET is_claimed=TRUE,claimed_user_id=$2 WHERE id=$1', [kamalaPersonId, kamalaAccount.id]);

    const afterClaim = (await getRoster(host).expect(200)).body as CalendarEventRosterDto;
    const kamalaClaimed = afterClaim.groups[0].people.find((p: CalendarEventRosterPersonDto) => p.personId === kamalaPersonId);
    expect(kamalaClaimed).toMatchObject({
      personId: kamalaPersonId,
      userId: kamalaAccount.id,
      hasApp: true,
      marker: null,
      proxyBy: hari.id,
      answeredByLabel: 'answered by Fictional Hari',
    });

    await request(app.getHttpServer())
      .post(`/calendar/events/${event.id}/rsvp`)
      .set(auth(kamalaAccount))
      .send({ response: 'MAYBE' })
      .expect(201);

    const afterSelfRsvp = (await getRoster(host).expect(200)).body as CalendarEventRosterDto;
    expect(afterSelfRsvp.counts).toMatchObject({ going: 1, maybe: 2, declined: 1, awaiting: 2 });
    const kamalaSelf = afterSelfRsvp.groups[1].people.find((p: CalendarEventRosterPersonDto) => p.personId === kamalaPersonId);
    expect(kamalaSelf).toMatchObject({
      personId: kamalaPersonId,
      userId: kamalaAccount.id,
      response: 'MAYBE',
      hasApp: true,
      marker: null,
      proxyBy: null,
      proxyByName: null,
      answeredByLabel: null,
    });
  });

  it('enforces organizer/manager-only access, masks private profiles to Member, and excludes revoked invitations', async () => {
    await request(app.getHttpServer()).get(`/calendar/events/${event.id}/roster`).expect(401);
    await getRoster(host, 'not-a-uuid').expect(400);
    await getRoster(host, randomUUID()).expect(404);
    await getRoster(hari).expect(404);
    await getRoster(anil).expect(404);
    await getRoster(outsider).expect(404);
    await getRoster(otherBranchManager).expect(404);

    await getRoster(branchManager).expect(200);
    await getRoster(superAdmin).expect(200);

    const privateEvent = await calendar.createEvent(host.id, {
      title: 'Fictional Private Ceremony',
      eventType: 'GENERAL_EVENT',
      audienceScope: EventAudienceScope.PRIVATE,
      branchId: branch,
      startsAt: new Date(Date.now() + 86400000 * 4).toISOString(),
      reminderOffsets: [],
      invitedUserIds: [hari.id],
    });
    await getRoster(branchManager, privateEvent.id).expect(404);
    await getRoster(superAdmin, privateEvent.id).expect(200);
    await getRoster(host, privateEvent.id).expect(200);

    await db.query("UPDATE persons SET profile_visibility='PRIVATE' WHERE id=$1", [anil.personId]);
    await db.query('UPDATE user_accounts SET is_suspended=TRUE WHERE id=$1', [sita.id]);
    await db.query('UPDATE event_invitations SET revoked_at=NOW() WHERE event_id=$1 AND invited_user_id=$2', [
      event.id,
      namelessAccount.id,
    ]);
    try {
      const masked = (await getRoster(host).expect(200)).body as CalendarEventRosterDto;
      const anilEntry = masked.people.find((p: CalendarEventRosterPersonDto) => p.personId === anil.personId);
      expect(anilEntry?.displayName).toBe('Member');

      const sitaEntry = masked.people.find((p: CalendarEventRosterPersonDto) => p.personId === sita.personId);
      expect(sitaEntry).toMatchObject({
        personId: sita.personId,
        userId: null,
        hasApp: false,
        marker: 'no app',
      });

      expect(masked.people.some((p: CalendarEventRosterPersonDto) => p.personId === namelessAccount.personId)).toBe(false);
      expect(masked.counts.total).toBe(5);
    } finally {
      await db.query("UPDATE persons SET profile_visibility='VERIFIED_COMMUNITY' WHERE id=$1", [anil.personId]);
      await db.query('UPDATE user_accounts SET is_suspended=FALSE WHERE id=$1', [sita.id]);
      await db.query('UPDATE event_invitations SET revoked_at=NULL WHERE event_id=$1 AND invited_user_id=$2', [
        event.id,
        namelessAccount.id,
      ]);
    }
  });
});
