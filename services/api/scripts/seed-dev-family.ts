/**
 * Phase 0 dev tooling: seed an explicitly fictional 3-generation family.
 *
 * Creates 10 persons and 4 password-less dev-login accounts (`*.fictional@example.test`)
 * linked to their Person records. It reuses the real repositories, so a second run
 * updates the same rows instead of duplicating them (idempotent).
 *
 * Composition (10 persons): 2 grandparents, 3 children, 2 spouses, 3 grandchildren.
 * The brief's "3 children with spouses" would be 11 people, so one child is unmarried
 * to keep the stated total of 10. No dates, Tithi values or gotra are invented: dates
 * stay unset and the repository's default gotra is used.
 *
 * Guards: refuses unless NODE_ENV === "development" and DATABASE_URL is set.
 *
 * Run:
 *   NODE_ENV=development DATABASE_URL=postgresql://... \
 *     npx ts-node scripts/seed-dev-family.ts
 */
import { Gender, LivingStatus, ParentType, SpouseStatus } from '@kashyap/contracts';

export const DEV_SEED_MARKER = '(Fictional)';

/** Hard guard: this tool must never touch a non-development database. */
export function assertDevelopmentEnvironment(env: NodeJS.ProcessEnv = process.env): void {
  if (env.NODE_ENV !== 'development') {
    const actual = env.NODE_ENV ?? '(unset)';
    throw new Error(`seed-dev-family refuses to run: NODE_ENV is "${actual}" but must be "development".`);
  }
}

/** The seed is driven by an explicit DATABASE_URL, never by ambient DB_* defaults. */
export function assertDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const url = (env.DATABASE_URL ?? '').trim();
  if (!url) throw new Error('seed-dev-family requires DATABASE_URL.');
  if (!/^postgres(ql)?:\/\//.test(url)) {
    throw new Error('DATABASE_URL must start with postgres:// or postgresql://.');
  }
  return url;
}

interface SeedPerson {
  key: string;
  firstName: string;
  lastName: string;
  gender: Gender;
  generation: number;
}

const PERSONS: SeedPerson[] = [
  { key: 'grandfather', firstName: 'Bhim Raj', lastName: 'Adhikari', gender: Gender.MALE, generation: 1 },
  { key: 'grandmother', firstName: 'Ganga Devi', lastName: 'Adhikari', gender: Gender.FEMALE, generation: 1 },
  { key: 'son-1', firstName: 'Hari', lastName: 'Adhikari', gender: Gender.MALE, generation: 2 },
  { key: 'spouse-1', firstName: 'Sita', lastName: 'Adhikari', gender: Gender.FEMALE, generation: 2 },
  { key: 'daughter-1', firstName: 'Gita', lastName: 'Adhikari', gender: Gender.FEMALE, generation: 2 },
  { key: 'spouse-2', firstName: 'Ram', lastName: 'Shrestha', gender: Gender.MALE, generation: 2 },
  { key: 'son-2', firstName: 'Krishna', lastName: 'Adhikari', gender: Gender.MALE, generation: 2 },
  { key: 'grandchild-1', firstName: 'Anil', lastName: 'Adhikari', gender: Gender.MALE, generation: 3 },
  { key: 'grandchild-2', firstName: 'Nisha', lastName: 'Adhikari', gender: Gender.FEMALE, generation: 3 },
  { key: 'grandchild-3', firstName: 'Prakash', lastName: 'Shrestha', gender: Gender.MALE, generation: 3 },
];

const PARENT_LINKS: Array<[string, string]> = [
  ['grandfather', 'son-1'],
  ['grandmother', 'son-1'],
  ['grandfather', 'daughter-1'],
  ['grandmother', 'daughter-1'],
  ['grandfather', 'son-2'],
  ['grandmother', 'son-2'],
  ['son-1', 'grandchild-1'],
  ['spouse-1', 'grandchild-1'],
  ['son-1', 'grandchild-2'],
  ['spouse-1', 'grandchild-2'],
  ['daughter-1', 'grandchild-3'],
  ['spouse-2', 'grandchild-3'],
];

const SPOUSE_LINKS: Array<[string, string]> = [
  ['son-1', 'spouse-1'],
  ['daughter-1', 'spouse-2'],
];

const DEV_ACCOUNTS: Array<{ personKey: string; email: string }> = [
  { personKey: 'grandfather', email: 'bhim.fictional@example.test' },
  { personKey: 'grandmother', email: 'ganga.fictional@example.test' },
  { personKey: 'son-1', email: 'hari.fictional@example.test' },
  { personKey: 'daughter-1', email: 'gita.fictional@example.test' },
];

const fullNameOf = (person: SeedPerson) => `${person.firstName} ${person.lastName} ${DEV_SEED_MARKER}`;

export interface SeedResult {
  persons: number;
  accounts: number;
  branchCode: string;
}

export async function seedDevFamily(env: NodeJS.ProcessEnv = process.env): Promise<SeedResult> {
  assertDevelopmentEnvironment(env);
  assertDatabaseUrl(env);

  const { NestFactory } = await import('@nestjs/core');
  const { AppModule } = await import('../src/app.module');
  const { DatabaseService } = await import('../src/database/database.service');
  const { PersonRepository } = await import('../src/database/repositories/person.repository');
  const { GenealogyLinkRepository } = await import('../src/database/repositories/genealogy-link.repository');
  const { BranchRepository } = await import('../src/database/repositories/branch.repository');

  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
  try {
    const db = app.get(DatabaseService);
    const personRepo = app.get(PersonRepository);
    const linkRepo = app.get(GenealogyLinkRepository);
    const branchRepo = app.get(BranchRepository);

    if (!db.isReady()) throw new Error('Database is not ready.');

    const branch = await branchRepo.create({
      nameNepali: 'विकास परिवार शाखा (काल्पनिक)',
      nameEnglish: 'Dev Family Branch (Fictional)',
      code: 'DEVFAM-FICT-01',
      moolGhar: null,
      kuldevata: null,
      description: 'Explicitly fictional family created by scripts/seed-dev-family.ts.',
    });

    const ids = new Map<string, string>();
    for (const person of PERSONS) {
      const fullName = fullNameOf(person);
      const existing = await db.query<{ id: string }>(
        `SELECT p.id FROM persons p
         JOIN person_names n ON n.person_id = p.id
         WHERE n.language = 'en' AND n.full_name = $1 AND p.is_archived = FALSE
         LIMIT 1`,
        [fullName],
      );
      if (existing.rows[0]) {
        ids.set(person.key, existing.rows[0].id);
        continue;
      }
      const created = await personRepo.createPerson(
        {
          generation: person.generation,
          gender: person.gender,
          living_status: LivingStatus.LIVING,
          branch_id: branch.id,
          is_claimed: false,
          is_archived: false,
        },
        [
          {
            language: 'en' as const,
            first_name: person.firstName,
            last_name: person.lastName,
            full_name: fullName,
            is_primary: true,
          },
        ],
      );
      ids.set(person.key, created.id);
    }

    await db.transaction(async client => {
      for (const [parentKey, childKey] of PARENT_LINKS) {
        await linkRepo.addParentLink(ids.get(parentKey)!, ids.get(childKey)!, ParentType.BIOLOGICAL, client);
      }
      for (const [personKey, spouseKey] of SPOUSE_LINKS) {
        await linkRepo.addSpouseLink(ids.get(personKey)!, ids.get(spouseKey)!, SpouseStatus.CURRENT, undefined, client);
      }
    });

    for (const account of DEV_ACCOUNTS) {
      const personId = ids.get(account.personKey)!;
      await db.transaction(async client => {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [account.email]);
        const existing = await client.query<{ user_id: string }>(
          'SELECT user_id FROM account_email_identities WHERE email = $1',
          [account.email],
        );
        let userId = existing.rows[0]?.user_id;
        if (!userId) {
          const created = await client.query<{ id: string }>(
            `INSERT INTO user_accounts (phone_number, consent_given, preferred_language)
             VALUES (NULL, TRUE, 'ne')
             RETURNING id`,
          );
          userId = created.rows[0].id;
          await client.query(
            'INSERT INTO account_email_identities (email, user_id) VALUES ($1, $2)',
            [account.email, userId],
          );
        }
        await client.query(
          `UPDATE user_accounts
           SET person_id = $1, is_active = TRUE, is_suspended = FALSE, updated_at = CURRENT_TIMESTAMP
           WHERE id = $2`,
          [personId, userId],
        );
        await personRepo.updateClaimStatus(personId, true, userId, client);
      });
    }

    return { persons: PERSONS.length, accounts: DEV_ACCOUNTS.length, branchCode: branch.code };
  } finally {
    await app.close();
  }
}

async function main(): Promise<void> {
  const result = await seedDevFamily();
  console.log(
    `Seeded fictional dev family: ${result.persons} persons, ${result.accounts} dev-login accounts ` +
      `(branch ${result.branchCode}). Emails: ${DEV_ACCOUNTS.map(a => a.email).join(', ')}`,
  );
}

if (require.main === module) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
