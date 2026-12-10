import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import {
  AnalyticsEventName,
  EventAudienceScope,
  EventType,
  Role,
  SpouseStatus,
} from '@kashyap/contracts';
import { randomUUID } from 'crypto';
import * as request from 'supertest';
import { AppModule } from '../src/app.module';
import { DatabaseService } from '../src/database/database.service';
import { SessionRepository } from '../src/database/repositories/session.repository';
import { UserRepository } from '../src/database/repositories/user.repository';
import { AnalyticsService, validateAnalyticsEvent } from '../src/modules/analytics';
import { getJwtSecret, JWT_ALGORITHM, JWT_AUDIENCE, JWT_ISSUER } from '../src/modules/auth/auth.constants';
import { CalendarAudienceReresolveService } from '../src/modules/calendar/calendar-audience-reresolve.service';
import { GenealogyService } from '../src/modules/genealogy/genealogy.service';
import { assertDatabaseIsolation, createDisposableDatabase, DisposableDatabase } from './helpers/disposable-db';

interface FixtureUser {
  id: string;
  personId: string | null;
  token: string;
}

describe('E4-5 Default audience (D-03) and Both Families marriage preset (EVT-02, EVT-13)', () => {
  let iso: DisposableDatabase;
  let app: INestApplication;
  let db: DatabaseService;
  let users: UserRepository;
  let sessions: SessionRepository;
  let jwt: JwtService;
  let genealogy: GenealogyService;
  let reresolve: CalendarAudienceReresolveService;
  let analytics: AnalyticsService;

  let branchA: string;
  let branchB: string;
  let branchC: string;
  let phoneSeq = 0;

  let admin: FixtureUser;
  let anil: FixtureUser;
  let ram: FixtureUser;
  let sita: FixtureUser;
  let hari: FixtureUser;
  let mGrandpa: FixtureUser;
  let shyam: FixtureUser;
  let gita: FixtureUser;
  let gitaSpouse: FixtureUser;
  let maternalAunt: FixtureUser;
  let mCousin: FixtureUser;
  let mCousinEx: FixtureUser;
  let greatUncle: FixtureUser;
  let bikash: FixtureUser;
  let unverifiedSib: FixtureUser;
  let hiddenCousin: FixtureUser;
  let hiddenChild: FixtureUser;
  let minorSister: FixtureUser;
  let spouseEx: FixtureUser;
  let unlinkedOrganizer: FixtureUser;
  let customPartnerAccount: FixtureUser;
  let partnerB: FixtureUser;
  let partnerBGrandpa: FixtureUser;
  let partnerBCousin: FixtureUser;
  let partnerBSpouse: FixtureUser;

  let kamalaPersonId: string;
  let mGrandmaPersonId: string;
  let raviPersonId: string;
  let bhaktaPersonId: string;
  let customPartnerPersonId: string;
  let partnerBGrandmaPersonId: string;

  const auth = (u: FixtureUser) => ({ Authorization: `Bearer ${u.token}` });
  const futureIso = (days = 4) => new Date(Date.now() + days * 86_400_000).toISOString();

  async function createMember(
    name: string,
    branchId: string,
    options: {
      generation?: number;
      role?: Role;
      linked?: boolean;
      visibility?: string;
      isMinorProtected?: boolean;
      livingStatus?: 'LIVING' | 'DECEASED';
    } = {},
  ): Promise<FixtureUser> {
    const phone = '+97798471' + String(++phoneSeq).padStart(5, '0');
    const u = await users.findOrCreateByPhone(phone);
    await users.setPhoneVerified(u.id, true);
    const role = options.role ?? (options.linked === false ? Role.REGISTERED_USER : Role.VERIFIED_MEMBER);
    await users.assignRole(u.id, role, role === Role.SUPER_ADMIN ? undefined : branchId);

    let personId: string | null = null;
    if (options.linked !== false) {
      personId = (
        await db.query<{ id: string }>(
          `INSERT INTO persons(
             gender, living_status, generation, branch_id, birth_year_bs,
             is_claimed, claimed_user_id, profile_visibility, is_minor_protected
           ) VALUES('MALE', $1, $2, $3, 2040, TRUE, $4, $5, $6) RETURNING id`,
          [
            options.livingStatus ?? 'LIVING',
            options.generation ?? 2,
            branchId,
            u.id,
            options.visibility ?? 'VERIFIED_COMMUNITY',
            Boolean(options.isMinorProtected),
          ],
        )
      ).rows[0].id;
      await db.query(
        `INSERT INTO person_names(person_id, language, first_name, last_name, full_name, is_primary)
         VALUES($1, 'en', 'Fictional', 'Member', $2, TRUE)`,
        [personId, name],
      );
      await db.query('UPDATE user_accounts SET person_id = $2 WHERE id = $1', [u.id, personId]);
    }

    const session = await sessions.createSession({
      userId: u.id,
      refreshTokenHash: randomUUID(),
      devicePlatform: 'WEB',
      ipAddress: '127.0.0.1',
      userAgent: 'e4-5-fixture',
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const token = jwt.sign(
      { sub: u.id, sid: session.id, phoneNumber: phone, tokenType: 'access' },
      { secret: getJwtSecret(), issuer: JWT_ISSUER, audience: JWT_AUDIENCE, algorithm: JWT_ALGORITHM },
    );
    return { id: u.id, personId, token };
  }

  async function createUnclaimedPerson(
    name: string,
    branchId: string,
    options: {
      generation?: number;
      livingStatus?: 'LIVING' | 'DECEASED';
      visibility?: string;
      isMinorProtected?: boolean;
    } = {},
  ): Promise<string> {
    const personId = (
      await db.query<{ id: string }>(
        `INSERT INTO persons(
           gender, living_status, generation, branch_id, birth_year_bs,
           is_claimed, profile_visibility, is_minor_protected
         ) VALUES('FEMALE', $1, $2, $3, 2010, FALSE, $4, $5) RETURNING id`,
        [
          options.livingStatus ?? 'LIVING',
          options.generation ?? 1,
          branchId,
          options.visibility ?? 'VERIFIED_COMMUNITY',
          Boolean(options.isMinorProtected),
        ],
      )
    ).rows[0].id;
    await db.query(
      `INSERT INTO person_names(person_id, language, first_name, last_name, full_name, is_primary)
       VALUES($1, 'en', 'Fictional', 'Unclaimed', $2, TRUE)`,
      [personId, name],
    );
    return personId;
  }

  async function addParent(parentId: string, childId: string, confidence: 'VERIFIED' | 'UNVERIFIED' = 'VERIFIED') {
    await db.query(
      `INSERT INTO parent_links(parent_id, child_id, confidence) VALUES($1, $2, $3) ON CONFLICT DO NOTHING`,
      [parentId, childId, confidence],
    );
  }

  async function addSpouse(
    personId: string,
    spouseId: string,
    status: SpouseStatus = SpouseStatus.CURRENT,
    confidence: 'VERIFIED' | 'UNVERIFIED' = 'VERIFIED',
  ) {
    await db.query(
      `INSERT INTO spouse_links(person_id, spouse_id, status, confidence) VALUES($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
      [personId, spouseId, status, confidence],
    );
  }

  beforeAll(async () => {
    iso = await createDisposableDatabase('calendar_default_audience');
    await assertDatabaseIsolation(iso.client, iso.dbName);

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();

    db = moduleRef.get(DatabaseService);
    users = moduleRef.get(UserRepository);
    sessions = moduleRef.get(SessionRepository);
    jwt = moduleRef.get(JwtService);
    genealogy = moduleRef.get(GenealogyService);
    reresolve = moduleRef.get(CalendarAudienceReresolveService);
    analytics = moduleRef.get(AnalyticsService);
    await assertDatabaseIsolation(db, iso.dbName);

    branchA = (
      await db.query<{ id: string }>(
        `INSERT INTO branches(code, name_nepali, name_english) VALUES('E45A', 'शाखा क', 'Fictional Branch A') RETURNING id`,
      )
    ).rows[0].id;
    branchB = (
      await db.query<{ id: string }>(
        `INSERT INTO branches(code, name_nepali, name_english) VALUES('E45B', 'शाखा ख', 'Fictional Branch B') RETURNING id`,
      )
    ).rows[0].id;
    branchC = (
      await db.query<{ id: string }>(
        `INSERT INTO branches(code, name_nepali, name_english) VALUES('E45C', 'शाखा ग', 'Fictional Branch C') RETURNING id`,
      )
    ).rows[0].id;

    admin = await createMember('Fictional Super Admin', branchA, { generation: 1, role: Role.SUPER_ADMIN });
    anil = await createMember('Fictional Anil', branchA, { generation: 3 });
    ram = await createMember('Fictional Ram', branchA, { generation: 2 });
    sita = await createMember('Fictional Sita', branchA, { generation: 2 });
    hari = await createMember('Fictional Hari', branchA, { generation: 1 });
    mGrandpa = await createMember('Fictional Maternal Grandpa', branchB, { generation: 1 });
    shyam = await createMember('Fictional Shyam', branchA, { generation: 2 });
    gita = await createMember('Fictional Gita', branchA, { generation: 3 });
    gitaSpouse = await createMember('Fictional Gita Spouse', branchB, { generation: 3 });
    maternalAunt = await createMember('Fictional Maternal Aunt', branchB, { generation: 2 });
    mCousin = await createMember('Fictional Maternal Cousin', branchB, { generation: 3 });
    mCousinEx = await createMember('Fictional Maternal Cousin Ex', branchB, { generation: 3 });
    greatUncle = await createMember('Fictional Great Uncle', branchA, { generation: 1 });
    bikash = await createMember('Fictional Bikash Outsider', branchC, { generation: 3 });
    unverifiedSib = await createMember('Fictional Unverified Sibling', branchA, { generation: 3 });
    hiddenCousin = await createMember('Fictional Hidden Cousin', branchA, {
      generation: 3,
      visibility: 'PRIVATE',
    });
    hiddenChild = await createMember('Fictional Hidden Child', branchA, { generation: 4 });
    minorSister = await createMember('Fictional Maya Minor', branchA, {
      generation: 3,
      isMinorProtected: true,
    });
    spouseEx = await createMember('Fictional Two Hop Spouse Ex', branchB, { generation: 3 });

    unlinkedOrganizer = await createMember('Fictional Unlinked', branchA, { linked: false });
    customPartnerAccount = await createMember('Fictional Custom Partner User', branchC, { linked: false });

    partnerB = await createMember('Fictional Partner B', branchB, { generation: 3 });
    partnerBGrandpa = await createMember('Fictional Partner B Grandpa', branchB, { generation: 1 });
    partnerBCousin = await createMember('Fictional Partner B Cousin', branchB, { generation: 3 });
    partnerBSpouse = await createMember('Fictional Partner B Cousin Spouse', branchC, { generation: 3 });

    kamalaPersonId = await createUnclaimedPerson('Fictional Kamala', branchA, { generation: 1 });
    mGrandmaPersonId = await createUnclaimedPerson('Fictional Maternal Grandma', branchB, { generation: 1 });
    raviPersonId = await createUnclaimedPerson('Fictional Ravi', branchA, { generation: 4 });
    bhaktaPersonId = await createUnclaimedPerson('Fictional Bhakta', branchA, {
      generation: 1,
      livingStatus: 'DECEASED',
    });
    customPartnerPersonId = await createUnclaimedPerson('Fictional Custom Partner Person', branchC, {
      generation: 3,
    });
    partnerBGrandmaPersonId = await createUnclaimedPerson('Fictional Partner B Grandma', branchB, {
      generation: 1,
    });

    // Bhakta (deceased great-grandfather) -> Hari, GreatUncle
    await addParent(bhaktaPersonId, hari.personId!);
    await addParent(bhaktaPersonId, greatUncle.personId!);

    // Paternal grandparents Hari & Kamala -> Ram, Shyam
    await addParent(hari.personId!, ram.personId!);
    await addParent(kamalaPersonId, ram.personId!);
    await addParent(hari.personId!, shyam.personId!);
    await addParent(kamalaPersonId, shyam.personId!);
    await addSpouse(hari.personId!, kamalaPersonId, SpouseStatus.CURRENT);

    // Maternal grandparents (in Branch B!) -> Sita, MaternalAunt
    await addParent(mGrandpa.personId!, sita.personId!);
    await addParent(mGrandmaPersonId, sita.personId!);
    await addParent(mGrandpa.personId!, maternalAunt.personId!);
    await addParent(mGrandmaPersonId, maternalAunt.personId!);
    await addSpouse(mGrandpa.personId!, mGrandmaPersonId, SpouseStatus.CURRENT);

    // Ram & Sita -> Anil, minorSister, unverifiedSib (UNVERIFIED)
    await addParent(ram.personId!, anil.personId!);
    await addParent(sita.personId!, anil.personId!);
    await addParent(ram.personId!, minorSister.personId!);
    await addParent(ram.personId!, unverifiedSib.personId!, 'UNVERIFIED');
    await addSpouse(ram.personId!, sita.personId!, SpouseStatus.CURRENT);

    // Anil -> Ravi (unclaimed son)
    await addParent(anil.personId!, raviPersonId);

    // Shyam -> Gita, hiddenCousin; hiddenCousin -> hiddenChild
    await addParent(shyam.personId!, gita.personId!);
    await addParent(shyam.personId!, hiddenCousin.personId!);
    await addParent(hiddenCousin.personId!, hiddenChild.personId!);
    await addSpouse(gita.personId!, gitaSpouse.personId!, SpouseStatus.CURRENT);
    // 2 spouse hops from Gita (should NOT be reached by Anil's default)
    await addSpouse(gitaSpouse.personId!, spouseEx.personId!, SpouseStatus.DIVORCED);

    // MaternalAunt -> mCousin; mCousin <-> mCousinEx (DIVORCED: ex-spouse 1 hop, MUST be included)
    await addParent(maternalAunt.personId!, mCousin.personId!);
    await addSpouse(mCousin.personId!, mCousinEx.personId!, SpouseStatus.DIVORCED);

    // Partner B's family tree (separate from Anil)
    const partnerBParent = await createUnclaimedPerson('Fictional Partner B Parent', branchB, {
      generation: 2,
    });
    const partnerBAunt = await createUnclaimedPerson('Fictional Partner B Aunt', branchB, {
      generation: 2,
    });
    await addParent(partnerBGrandpa.personId!, partnerBParent);
    await addParent(partnerBGrandmaPersonId, partnerBParent);
    await addParent(partnerBGrandpa.personId!, partnerBAunt);
    await addParent(partnerBGrandmaPersonId, partnerBAunt);
    await addParent(partnerBParent, partnerB.personId!);
    await addParent(partnerBAunt, partnerBCousin.personId!);
    await addSpouse(partnerBCousin.personId!, partnerBSpouse.personId!, SpouseStatus.CURRENT);
  }, 120_000);

  afterAll(async () => {
    if (app) await app.close();
    if (iso) await iso.drop();
  });

  it('AC-EVT-02-1: D-03 default preview resolves paternal & maternal grandparents descendants + spouses (ex-spouses 1 hop), omits hidden/unverified/deceased, and reports unclaimed count', async () => {
    // Omitted audience defaults to D-03
    const omittedRes = await request(app.getHttpServer())
      .post('/calendar/events/preview')
      .set(auth(anil))
      .send({ audienceScope: EventAudienceScope.FAMILY })
      .expect(201);

    // Explicit DEFAULT selection resolves identically
    const explicitRes = await request(app.getHttpServer())
      .post('/calendar/events/preview')
      .set(auth(anil))
      .send({
        audienceScope: EventAudienceScope.FAMILY,
        audienceSelection: { type: 'DEFAULT' },
      })
      .expect(201);

    expect(omittedRes.body.selection).toEqual({ type: 'DEFAULT' });
    expect(explicitRes.body.selection).toEqual({ type: 'DEFAULT' });

    const expectedRecipientIds = [
      hari.id,
      mGrandpa.id,
      ram.id,
      sita.id,
      shyam.id,
      maternalAunt.id,
      gita.id,
      gitaSpouse.id,
      mCousin.id,
      mCousinEx.id, // ex-spouse counts as 1 hop
    ].sort();

    expect(omittedRes.body.recipientCount).toBe(expectedRecipientIds.length);
    expect(omittedRes.body.recipients.map((r: { userId: string }) => r.userId).sort()).toEqual(expectedRecipientIds);
    expect(explicitRes.body.recipients.map((r: { userId: string }) => r.userId).sort()).toEqual(expectedRecipientIds);

    // Unclaimed relatives without the app: Kamala, MGrandma, Ravi (NOT Bhakta who is DECEASED)
    expect(omittedRes.body.unclaimedPersonCount).toBe(3);
    expect(omittedRes.body.unclaimedPersonIds.sort()).toEqual(
      [kamalaPersonId, mGrandmaPersonId, raviPersonId].sort(),
    );
    expect(omittedRes.body.relativesWithoutAppLabel).toBe('3 relatives without the app');

    // Privacy & excluded nodes never appear anywhere in preview JSON
    const serialized = JSON.stringify(omittedRes.body);
    expect(serialized).not.toContain('+977');
    expect(serialized).not.toContain(hiddenCousin.personId!);
    expect(serialized).not.toContain(hiddenChild.personId!);
    expect(serialized).not.toContain(minorSister.personId!);
    expect(serialized).not.toContain(unverifiedSib.personId!);
    expect(serialized).not.toContain(greatUncle.personId!);
    expect(serialized).not.toContain(bikash.personId!);
    expect(serialized).not.toContain(spouseEx.personId!);
    expect(serialized).not.toContain(bhaktaPersonId);

    // Organizer can edit the preview (exclude GitaSpouse) before publishing
    const editedRes = await request(app.getHttpServer())
      .post('/calendar/events/preview')
      .set(auth(anil))
      .send({
        audienceScope: EventAudienceScope.FAMILY,
        audienceSelection: {
          type: 'DEFAULT',
          excludePersonIds: [gitaSpouse.personId!],
        },
      })
      .expect(201);

    expect(editedRes.body.recipients.map((r: { userId: string }) => r.userId).sort()).toEqual(
      expectedRecipientIds.filter((id) => id !== gitaSpouse.id).sort(),
    );

    // Publish with the edited previewId
    const created = (
      await request(app.getHttpServer())
        .post('/calendar/events')
        .set(auth(anil))
        .send({
          title: 'Fictional Goth Puja D-03',
          eventType: EventType.KUL_PUJA,
          audienceScope: EventAudienceScope.FAMILY,
          startsAt: futureIso(5),
          audienceSelection: editedRes.body.selection,
          audiencePreviewId: editedRes.body.previewId,
        })
        .expect(201)
    ).body;

    expect(created.invitedUserIds.sort()).toEqual(
      expectedRecipientIds.filter((id) => id !== gitaSpouse.id).sort(),
    );

    // History read succeeds for organizer on DEFAULT preset
    const history = (
      await request(app.getHttpServer())
        .get(`/calendar/events/${created.id}/history`)
        .set(auth(anil))
        .expect(200)
    ).body;
    expect(history[0].audienceEvidence.basis.nodes.length).toBeGreaterThan(5);
    expect(history[0].audienceEvidence.basis.edges.every((e: { confidence: string }) => e.confidence === 'VERIFIED')).toBe(
      true,
    );
  });

  it('AC-EVT-02-1: the D-03 default is offered as a preview the organizer confirms; publishing without a selection never invites it', async () => {
    // Regression: a publish with no selection must not silently invite the whole default audience.
    const direct = (
      await request(app.getHttpServer())
        .post('/calendar/events')
        .set(auth(anil))
        .send({
          title: 'Fictional Direct Family Puja',
          eventType: EventType.KUL_PUJA,
          audienceScope: EventAudienceScope.FAMILY,
          startsAt: futureIso(6),
        })
        .expect(201)
    ).body;
    expect(direct.invitedUserIds ?? []).not.toContain(hari.id);
    expect(direct.invitedUserIds ?? []).not.toContain(mGrandpa.id);

    const preview = (
      await request(app.getHttpServer())
        .post('/calendar/events/preview')
        .set(auth(anil))
        .send({ audienceScope: EventAudienceScope.FAMILY })
        .expect(201)
    ).body;
    const confirmed = (
      await request(app.getHttpServer())
        .post('/calendar/events')
        .set(auth(anil))
        .send({
          title: 'Fictional Confirmed Default Puja',
          eventType: EventType.KUL_PUJA,
          audienceScope: EventAudienceScope.FAMILY,
          audienceSelection: preview.selection,
          audiencePreviewId: preview.previewId,
          startsAt: futureIso(6),
        })
        .expect(201)
    ).body;
    expect(confirmed.invitedUserIds).toContain(hari.id);
    expect(confirmed.invitedUserIds).toContain(mGrandpa.id);
    expect(confirmed.invitedUserIds).toContain(mCousinEx.id);

    // Hari has father Bhakta (no grandparents in DB) -> falls back to Bhakta's descendants + spouses
    const hariPreview = (
      await request(app.getHttpServer())
        .post('/calendar/events/preview')
        .set(auth(hari))
        .send({ audienceScope: EventAudienceScope.FAMILY })
        .expect(201)
    ).body;
    expect(hariPreview.recipients.map((r: { userId: string }) => r.userId)).toEqual(
      expect.arrayContaining([ram.id, sita.id, shyam.id, anil.id, gita.id, greatUncle.id]),
    );
    expect(hariPreview.unclaimedPersonIds).toEqual(
      expect.arrayContaining([kamalaPersonId, raviPersonId]),
    );
  });

  it('AC-EVT-13-1: BOTH_FAMILIES preset combines Anil default audience with custom-included partner and labels both groups separately', async () => {
    // 1. Custom-included partner as an unlinked account (not yet in the tree)
    const preview = (
      await request(app.getHttpServer())
        .post('/calendar/events/preview')
        .set(auth(anil))
        .send({
          audienceScope: EventAudienceScope.FAMILY,
          audienceSelection: {
            type: 'BOTH_FAMILIES',
            partnerAPersonId: anil.personId,
            includeUserIds: [customPartnerAccount.id],
          },
        })
        .expect(201)
    ).body;

    expect(preview.groups).toHaveLength(2);
    expect(preview.groups[0].key).toBe('partner_a');
    expect(preview.groups[0].label).toBeTruthy();
    expect(preview.groups[0].recipients.map((r: { userId: string }) => r.userId)).toContain(hari.id);
    expect(preview.groups[0].recipients.map((r: { userId: string }) => r.userId)).not.toContain(customPartnerAccount.id);

    expect(preview.groups[1].key).toBe('custom_include');
    expect(preview.groups[1].label).toBeTruthy();
    expect(preview.groups[1].label).not.toBe(preview.groups[0].label);
    expect(preview.groups[1].recipients.map((r: { userId: string }) => r.userId)).toEqual([customPartnerAccount.id]);

    expect(preview.recipients.map((r: { userId: string }) => r.userId)).toContain(customPartnerAccount.id);
    expect(preview.recipients.map((r: { userId: string }) => r.userId)).toContain(hari.id);

    const created = (
      await request(app.getHttpServer())
        .post('/calendar/events')
        .set(auth(anil))
        .send({
          title: 'Fictional Biwaha Custom Partner',
          eventType: EventType.BIWAHA,
          audienceScope: EventAudienceScope.FAMILY,
          startsAt: futureIso(7),
          audienceSelection: preview.selection,
          audiencePreviewId: preview.previewId,
        })
        .expect(201)
    ).body;
    expect(created.invitedUserIds).toContain(customPartnerAccount.id);
    expect(created.invitedUserIds).toContain(hari.id);

    // 2. Custom-included partner as an unclaimed Person
    const personIncludePreview = (
      await request(app.getHttpServer())
        .post('/calendar/events/preview')
        .set(auth(anil))
        .send({
          audienceScope: EventAudienceScope.FAMILY,
          audienceSelection: {
            type: 'BOTH_FAMILIES',
            includePersonIds: [customPartnerPersonId],
          },
        })
        .expect(201)
    ).body;
    expect(personIncludePreview.groups).toHaveLength(2);
    expect(personIncludePreview.groups[1].unclaimedPersonIds).toEqual([customPartnerPersonId]);
    expect(personIncludePreview.unclaimedPersonIds).toContain(customPartnerPersonId);
  });

  it('EVT-13: BOTH_FAMILIES with two in-tree partners unites both grandparent-descendant+spouse audiences and enforces privacy/auth boundaries', async () => {
    const preview = (
      await request(app.getHttpServer())
        .post('/calendar/events/preview')
        .set(auth(anil))
        .send({
          audienceScope: EventAudienceScope.FAMILY,
          audienceSelection: {
            type: 'BOTH_FAMILIES',
            partnerAPersonId: anil.personId,
            partnerBPersonId: partnerB.personId,
          },
        })
        .expect(201)
    ).body;

    expect(preview.groups).toHaveLength(2);
    expect(preview.groups[0].key).toBe('partner_a');
    expect(preview.groups[1].key).toBe('partner_b');
    expect(preview.groups[1].label).not.toBe(preview.groups[0].label);

    const allUserIds = preview.recipients.map((r: { userId: string }) => r.userId);
    expect(allUserIds).toEqual(
      expect.arrayContaining([
        hari.id,
        mGrandpa.id,
        partnerB.id,
        partnerBGrandpa.id,
        partnerBCousin.id,
        partnerBSpouse.id,
      ]),
    );
    expect(preview.unclaimedPersonIds).toEqual(
      expect.arrayContaining([kamalaPersonId, mGrandmaPersonId, raviPersonId, partnerBGrandmaPersonId]),
    );

    // Outsider Bikash cannot probe two unrelated Persons via BOTH_FAMILIES
    await request(app.getHttpServer())
      .post('/calendar/events/preview')
      .set(auth(bikash))
      .send({
        audienceScope: EventAudienceScope.FAMILY,
        audienceSelection: {
          type: 'BOTH_FAMILIES',
          partnerAPersonId: anil.personId,
          partnerBPersonId: partnerB.personId,
        },
      })
      .expect(403);

    // Hidden (PRIVATE) Person cannot be probed via partnerBPersonId or includePersonIds
    await request(app.getHttpServer())
      .post('/calendar/events/preview')
      .set(auth(anil))
      .send({
        audienceScope: EventAudienceScope.FAMILY,
        audienceSelection: {
          type: 'BOTH_FAMILIES',
          partnerAPersonId: anil.personId,
          partnerBPersonId: hiddenCousin.personId,
        },
      })
      .expect(403);

    await request(app.getHttpServer())
      .post('/calendar/events/preview')
      .set(auth(anil))
      .send({
        audienceScope: EventAudienceScope.FAMILY,
        audienceSelection: {
          type: 'DEFAULT',
          includePersonIds: [hiddenCousin.personId],
        },
      })
      .expect(403);
  });

  it('AC-EVT-02-2: blocks unlinked organizer from previewing or publishing DEFAULT or BOTH_FAMILIES presets', async () => {
    for (const payload of [
      { audienceScope: EventAudienceScope.FAMILY },
      { audienceScope: EventAudienceScope.FAMILY, audienceSelection: { type: 'DEFAULT' } },
      {
        audienceScope: EventAudienceScope.FAMILY,
        audienceSelection: { type: 'BOTH_FAMILIES', includeUserIds: [anil.id] },
      },
    ]) {
      const res = await request(app.getHttpServer())
        .post('/calendar/events/preview')
        .set(auth(unlinkedOrganizer))
        .send(payload)
        .expect(422);
      expect(res.body).toMatchObject({ errorCode: 'ORGANIZER_NOT_LINKED' });
    }
  });

  it('E3-6 integration: deleting an edge inside a preset audience marks event stale and re-resolves cleanly; divorce keeps 1-hop ex-spouse', async () => {
    const preview = (
      await request(app.getHttpServer())
        .post('/calendar/events/preview')
        .set(auth(anil))
        .send({ audienceScope: EventAudienceScope.FAMILY })
        .expect(201)
    ).body;

    const created = (
      await request(app.getHttpServer())
        .post('/calendar/events')
        .set(auth(anil))
        .send({
          title: 'Fictional E3-6 Preset Cascade Check',
          eventType: EventType.KUL_PUJA,
          audienceScope: EventAudienceScope.FAMILY,
          startsAt: futureIso(8),
          audienceSelection: preview.selection,
          audiencePreviewId: preview.previewId,
        })
        .expect(201)
    ).body;

    // 1. Divorce Gita <-> GitaSpouse -> trigger fires, re-resolve keeps GitaSpouse (1 hop) and clears stale
    await db.query(
      `UPDATE spouse_links SET status = 'DIVORCED' WHERE person_id = $1 AND spouse_id = $2`,
      [gita.personId, gitaSpouse.personId],
    );
    expect(
      (await db.query('SELECT audience_stale_since FROM calendar_events WHERE id = $1', [created.id])).rows[0]
        .audience_stale_since,
    ).not.toBeNull();
    await reresolve.processPendingReresolutions();
    expect(
      (await db.query('SELECT audience_stale_since FROM calendar_events WHERE id = $1', [created.id])).rows[0]
        .audience_stale_since,
    ).toBeNull();
    await request(app.getHttpServer()).get(`/calendar/events/${created.id}`).set(auth(gitaSpouse)).expect(200);

    // 2. Delete spouse link Gita <-> GitaSpouse -> trigger fires, re-resolve revokes GitaSpouse -> 404
    await genealogy.removeSpouseLink(gita.personId!, gitaSpouse.personId!, {
      id: admin.id,
      roles: [Role.SUPER_ADMIN],
    });
    expect(
      (await db.query('SELECT audience_stale_since FROM calendar_events WHERE id = $1', [created.id])).rows[0]
        .audience_stale_since,
    ).not.toBeNull();
    await reresolve.processPendingReresolutions();
    await request(app.getHttpServer()).get(`/calendar/events/${created.id}`).set(auth(gitaSpouse)).expect(404);
    await request(app.getHttpServer()).get(`/calendar/events/${created.id}`).set(auth(gita)).expect(200);

    // Restore spouse link for clean state
    await addSpouse(gita.personId!, gitaSpouse.personId!, SpouseStatus.CURRENT);
  });

  it('Analytics: records GENEALOGY_DEFAULT and GENEALOGY_BOTH_FAMILIES audience_preset values', async () => {
    expect(
      validateAnalyticsEvent(AnalyticsEventName.EVENT_PUBLISHED, {
        type: EventType.KUL_PUJA,
        audience_preset: 'GENEALOGY_DEFAULT',
        recipient_bucket: '1-10',
      }),
    ).toEqual({
      type: EventType.KUL_PUJA,
      audience_preset: 'GENEALOGY_DEFAULT',
      recipient_bucket: '1-10',
    });
    expect(
      validateAnalyticsEvent(AnalyticsEventName.EVENT_PUBLISHED, {
        type: EventType.BIWAHA,
        audience_preset: 'GENEALOGY_BOTH_FAMILIES',
        recipient_bucket: '11-50',
      }),
    ).toEqual({
      type: EventType.BIWAHA,
      audience_preset: 'GENEALOGY_BOTH_FAMILIES',
      recipient_bucket: '11-50',
    });

    const recordSpy = jest.spyOn(analytics, 'record');
    try {
      const defPreview = (
        await request(app.getHttpServer())
          .post('/calendar/events/preview')
          .set(auth(anil))
          .send({ audienceScope: EventAudienceScope.FAMILY })
          .expect(201)
      ).body;
      await request(app.getHttpServer())
        .post('/calendar/events')
        .set(auth(anil))
        .send({
          title: 'Fictional Analytics Default',
          eventType: EventType.KUL_PUJA,
          audienceScope: EventAudienceScope.FAMILY,
          startsAt: futureIso(9),
          audienceSelection: defPreview.selection,
          audiencePreviewId: defPreview.previewId,
        })
        .expect(201);
      expect(recordSpy).toHaveBeenCalledWith(
        AnalyticsEventName.EVENT_PUBLISHED,
        anil.id,
        expect.objectContaining({ audience_preset: 'GENEALOGY_DEFAULT' }),
      );

      const bothPreview = (
        await request(app.getHttpServer())
          .post('/calendar/events/preview')
          .set(auth(anil))
          .send({
            audienceScope: EventAudienceScope.FAMILY,
            audienceSelection: {
              type: 'BOTH_FAMILIES',
              partnerAPersonId: anil.personId,
              partnerBPersonId: partnerB.personId,
            },
          })
          .expect(201)
      ).body;
      await request(app.getHttpServer())
        .post('/calendar/events')
        .set(auth(anil))
        .send({
          title: 'Fictional Analytics Both Families',
          eventType: EventType.BIWAHA,
          audienceScope: EventAudienceScope.FAMILY,
          startsAt: futureIso(10),
          audienceSelection: bothPreview.selection,
          audiencePreviewId: bothPreview.previewId,
        })
        .expect(201);
      expect(recordSpy).toHaveBeenCalledWith(
        AnalyticsEventName.EVENT_PUBLISHED,
        anil.id,
        expect.objectContaining({ audience_preset: 'GENEALOGY_BOTH_FAMILIES' }),
      );
    } finally {
      recordSpy.mockRestore();
    }
  });
});
