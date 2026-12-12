import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as request from 'supertest';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { BS_CALENDAR_DATASET_VERSION, BS_CALENDAR_YEARS, bsToAd } from '@kashyap/localization';
import { EventAudienceScope, Role } from '@kashyap/contracts';
import { AppModule } from '../src/app.module';
import { DatabaseService } from '../src/database/database.service';
import { UserRepository } from '../src/database/repositories/user.repository';
import { SessionRepository } from '../src/database/repositories/session.repository';
import { getJwtSecret, JWT_ALGORITHM, JWT_AUDIENCE, JWT_ISSUER } from '../src/modules/auth/auth.constants';
import { isBsOnlyDate } from '../src/modules/genealogy/bs-only-date';
import { createDisposableDatabase, DisposableDatabase, assertDatabaseIsolation } from './helpers/disposable-db';

describe('BS conversion gate (E2-2, AC-BS-SWITCH-1, PostgreSQL/HTTP)', () => {
  const key = 'calendar.bsConversionApproved';
  const reason = 'Fictional D-04 gate test toggle';
  let iso: DisposableDatabase;
  let app: INestApplication;
  let db: DatabaseService;
  let users: UserRepository;
  let admin: { id: string; token: string };
  let member: { id: string; token: string };
  let unlinked: { id: string; token: string };
  let branchId: string;

  const auth = (u: { token: string }) => ({ Authorization: `Bearer ${u.token}` });

  beforeAll(async () => {
    iso = await createDisposableDatabase('bs_gate');
    await assertDatabaseIsolation(iso.client, iso.dbName);
    process.env.DB_NAME = iso.dbName;

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    db = moduleRef.get(DatabaseService);
    users = moduleRef.get(UserRepository);
    await assertDatabaseIsolation(db, iso.dbName);

    branchId = (
      await db.query("INSERT INTO branches(code, name_nepali, name_english) VALUES ('BSG1', 'परीक्षण', 'Fictional BS Gate') RETURNING id")
    ).rows[0].id;

    async function makeAccount(phone: string, role?: Role, withPerson = true) {
      const u = await users.findOrCreateByPhone(phone);
      await users.setPhoneVerified(u.id, true);
      if (role) await users.assignRole(u.id, role, role === Role.SUPER_ADMIN ? undefined : branchId);
      if (withPerson) {
        const person = (
          await db.query('INSERT INTO persons(branch_id, generation, birth_year_bs, is_claimed, claimed_user_id) VALUES($1, 1, 2040, true, $2) RETURNING id', [
            branchId,
            u.id,
          ])
        ).rows[0];
        await db.query('UPDATE user_accounts SET person_id=$2 WHERE id=$1', [u.id, person.id]);
        await db.query("INSERT INTO person_names(person_id, language, first_name, last_name, full_name) VALUES($1, 'en', 'Fictional', 'Gate', 'Fictional Gate')", [
          person.id,
        ]);
      }
      const session = await moduleRef.get(SessionRepository).createSession({
        userId: u.id,
        refreshTokenHash: randomUUID(),
        devicePlatform: 'WEB',
        ipAddress: '127.0.0.1',
        userAgent: 'bs-gate-fixture',
        expiresAt: new Date(Date.now() + 3600000),
      });
      const token = moduleRef
        .get(JwtService)
        .sign({ sub: u.id, sid: session.id, tokenType: 'access' }, { secret: getJwtSecret(), issuer: JWT_ISSUER, audience: JWT_AUDIENCE, algorithm: JWT_ALGORITHM });
      return { id: u.id, token };
    }

    admin = await makeAccount('+9779847666601', Role.SUPER_ADMIN);
    member = await makeAccount('+9779847666602', Role.VERIFIED_MEMBER);
    unlinked = await makeAccount('+9779847666603', undefined, false);
  }, 60000);

  afterAll(async () => {
    if (app) await app.close();
    if (iso) await iso.drop();
  });

  async function setGate(value: boolean) {
    const list = await request(app.getHttpServer()).get('/admin/settings').set(auth(admin)).expect(200);
    const current = list.body.find((s: { key: string }) => s.key === key);
    return request(app.getHttpServer())
      .patch(`/admin/settings/${key}`)
      .set(auth(admin))
      .send({ value, version: current.version, reason })
      .expect(200);
  }

  it('AC-BS-SWITCH-1: seeds calendar.bsConversionApproved=false, blocks both BS flows when OFF, and advertises false in /capabilities', async () => {
    const row = (await db.query('SELECT value, version FROM application_settings WHERE setting_key=$1', [key])).rows[0];
    expect(row).toEqual({ value: false, version: 1 });

    const capsOff = await request(app.getHttpServer()).get('/capabilities').set(auth(member)).expect(200);
    expect(capsOff.body.bsConversionApproved).toBe(false);
    expect(capsOff.body.calendarDatasetVersion).toBe(BS_CALENDAR_DATASET_VERSION);
    const etagOff = capsOff.headers.etag;
    await request(app.getHttpServer()).get('/capabilities').set(auth(member)).set('If-None-Match', etagOff).expect(304);

    // Non-Super-Admin cannot flip the gate; invalid values rejected
    await request(app.getHttpServer()).patch(`/admin/settings/${key}`).set(auth(member)).send({ value: true, version: 1, reason }).expect(403);
    await request(app.getHttpServer()).patch(`/admin/settings/${key}`).set(auth(admin)).send({ value: 'true', version: 1, reason }).expect(400);

    // Guard 1 (OFF): BS DOB onboarding returns 503 with exact existing message
    const dobRes = await request(app.getHttpServer())
      .post('/profile/onboarding')
      .set(auth(unlinked))
      .send({
        fullName: 'Fictional Unlinked',
        nameLanguage: 'en',
        birthDate: { calendar: 'BS', value: '2056-01-01' },
      })
      .expect(503);
    expect(dobRes.body.message).toBe('BS birth date validation is awaiting approved calendar data; enter the original AD date if known');

    // Guard 2 (OFF): BS-dated event cannot schedule reminders; without reminders it stores no starts_at
    const remRes = await request(app.getHttpServer())
      .post('/calendar/events')
      .set(auth(member))
      .send({
        title: 'Fictional BS Event Off',
        eventType: 'GENERAL_EVENT',
        audienceScope: EventAudienceScope.PRIVATE,
        solarDate: '2084-05-15',
        reminderOffsets: [60],
      })
      .expect(400);
    expect(remRes.body.message).toBe('Reminders require an explicit future Gregorian event time; BS/Tithi conversion is unavailable');

    const unscheduled = await request(app.getHttpServer())
      .post('/calendar/events')
      .set(auth(member))
      .send({
        title: 'Fictional BS Event No Reminders',
        eventType: 'GENERAL_EVENT',
        audienceScope: EventAudienceScope.PRIVATE,
        solarDate: '2084-05-15',
      })
      .expect(201);
    expect(unscheduled.body.startsAt).toBeNull();
    expect((await db.query('SELECT * FROM calendar_event_day_reminders WHERE event_id=$1', [unscheduled.body.id])).rows).toHaveLength(0);
  });

  it('AC-BS-SWITCH-1: audits toggle to true, invalidates /capabilities ETag immediately, and lifts guards only for verified BS years', async () => {
    const capsBefore = await request(app.getHttpServer()).get('/capabilities').set(auth(member)).expect(200);
    const oldEtag = capsBefore.headers.etag;

    const updated = await setGate(true);
    expect(updated.body.value).toBe(true);
    expect(updated.body.version).toBe(2);

    const history = await request(app.getHttpServer()).get(`/admin/settings/${key}/history`).set(auth(admin)).expect(200);
    expect(history.body.items[0]).toMatchObject({ version: 2, oldValue: false, newValue: true, actorId: admin.id, reason });
    const audits = await db.query("SELECT new_value FROM audit_outbox WHERE action='APPLICATION_SETTING_CHANGED' AND new_value->>'key'=$1", [key]);
    expect(audits.rows).toHaveLength(1);

    // Capabilities updates immediately on the next request and old ETag no longer returns 304
    const capsAfter = await request(app.getHttpServer())
      .get('/capabilities')
      .set(auth(member))
      .set('If-None-Match', oldEtag)
      .expect(200);
    expect(capsAfter.body.bsConversionApproved).toBe(true);
    expect(capsAfter.headers.etag).not.toBe(oldEtag);
    await request(app.getHttpServer()).get('/capabilities').set(auth(member)).set('If-None-Match', capsAfter.headers.etag).expect(304);

    // Unverified/provisional years stay blocked even when gate is ON
    await request(app.getHttpServer())
      .post('/profile/onboarding')
      .set(auth(unlinked))
      .send({ fullName: 'Fictional Unlinked', nameLanguage: 'en', birthDate: { calendar: 'BS', value: '2062-01-01' } })
      .expect(503);
    await request(app.getHttpServer())
      .post('/calendar/events')
      .set(auth(member))
      .send({
        title: 'Fictional Unverified BS Event',
        eventType: 'GENERAL_EVENT',
        audienceScope: EventAudienceScope.PRIVATE,
        solarDate: '2084-05-15',
        reminderOffsets: [60],
      })
      .expect(400);

    // Temporarily mark 2056 & 2084 as 'verified' and 2085 as 'provisional' inside this isolated test
    const prev2056 = BS_CALENDAR_YEARS[2056].confidence;
    const prev2084 = BS_CALENDAR_YEARS[2084].confidence;
    const prev2085 = BS_CALENDAR_YEARS[2085].confidence;
    BS_CALENDAR_YEARS[2056].confidence = 'verified';
    BS_CALENDAR_YEARS[2084].confidence = 'verified';
    BS_CALENDAR_YEARS[2085].confidence = 'provisional';
    try {
      // Guard 1 lifted for verified BS year
      const onboarded = await request(app.getHttpServer())
        .post('/profile/onboarding')
        .set(auth(unlinked))
        .send({ fullName: 'Fictional BS Member', nameLanguage: 'ne', birthDate: { calendar: 'BS', value: '2056-01-01' } })
        .expect(201);
      expect(onboarded.body.personalProfile.birthDate).toEqual({ calendar: 'BS', value: '2056-01-01' });

      // Out-of-range BS DOB still rejected (no conversion outside 2000-2090)
      await request(app.getHttpServer())
        .post('/profile/onboarding')
        .set(auth(unlinked))
        .send({ fullName: 'Fictional BS Member', nameLanguage: 'ne', birthDate: { calendar: 'BS', value: '1985-05-10' } })
        .expect(400);

      // Guard 2 lifted for verified future BS year: schedules event-day + offset reminders
      const scheduledBs = await request(app.getHttpServer())
        .post('/calendar/events')
        .set(auth(member))
        .send({
          title: 'Fictional Verified BS Ceremony',
          eventType: 'GENERAL_EVENT',
          audienceScope: EventAudienceScope.PRIVATE,
          solarDate: '2084-05-15',
          reminderOffsets: [60],
        })
        .expect(201);
      expect(scheduledBs.body.solarDate).toBe('2084-05-15');
      expect(scheduledBs.body.isAllDay).toBe(true);
      expect(scheduledBs.body.startsAt).toBe(bsToAd(2084, 5, 15)!.toISOString());

      const dayReminders = await db.query('SELECT local_date::text FROM calendar_event_day_reminders WHERE event_id=$1', [scheduledBs.body.id]);
      const offsetReminders = await db.query('SELECT offset_minutes FROM calendar_event_reminders WHERE event_id=$1', [scheduledBs.body.id]);
      expect(dayReminders.rows).toHaveLength(1);
      expect(offsetReminders.rows.map((r: { offset_minutes: number }) => r.offset_minutes)).toEqual([60]);

      // Updating title on a converted BS event works cleanly without startsAt vs solarDate conflict
      const edited = await request(app.getHttpServer())
        .patch(`/calendar/events/${scheduledBs.body.id}`)
        .set(auth(member))
        .send({ version: 1, title: 'Fictional Verified BS Ceremony Updated' })
        .expect(200);
      expect(edited.body.title).toBe('Fictional Verified BS Ceremony Updated');
      expect(edited.body.startsAt).toBe(bsToAd(2084, 5, 15)!.toISOString());

      // Provisional year still cannot schedule reminders
      await request(app.getHttpServer())
        .post('/calendar/events')
        .set(auth(member))
        .send({
          title: 'Fictional Provisional BS Event',
          eventType: 'GENERAL_EVENT',
          audienceScope: EventAudienceScope.PRIVATE,
          solarDate: '2085-05-15',
          reminderOffsets: [60],
        })
        .expect(400);

      // E2-5 BS-only behaviour preserved
      expect(isBsOnlyDate('1985-05-10', null, 'birthDateBs')).toBe(true);
    } finally {
      BS_CALENDAR_YEARS[2056].confidence = prev2056;
      BS_CALENDAR_YEARS[2084].confidence = prev2084;
      BS_CALENDAR_YEARS[2085].confidence = prev2085;
    }

    // Migration down script refuses rollback once edited
    const downSql = fs.readFileSync(path.resolve(__dirname, '../../../database/migrations/088_bs_conversion_gate.down.sql'), 'utf8');
    await expect(db.query(downSql)).rejects.toThrow('reconcile BS conversion gate');
  });
});
