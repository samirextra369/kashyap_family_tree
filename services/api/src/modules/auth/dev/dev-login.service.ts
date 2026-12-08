import { ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { DatabaseService } from '../../../database/database.service';
import { UserRepository, UserAccountRecord } from '../../../database/repositories/user.repository';
import { AuditOutboxRepository } from '../../../database/repositories/audit-outbox.repository';
import { AuthService } from '../auth.service';
import { normalizeEmail } from '../email/email-auth.service';
import { devLoginEnabled } from './dev-login.policy';

@Injectable()
export class DevLoginService {
  private readonly logger = new Logger(DevLoginService.name);
  private readonly enabled: boolean;

  constructor(
    private readonly db: DatabaseService,
    private readonly users: UserRepository,
    private readonly audit: AuditOutboxRepository,
    private readonly auth: AuthService,
  ) {
    this.enabled = devLoginEnabled(); // throws at boot outside development/test
    if (this.enabled) this.logger.warn('DEV LOGIN ENABLED: password-less sign-in is open on this instance');
  }

  /** Signs in (creating the account if needed) as the email identity, with no code. */
  async login(emailInput: string, ip: string, agent: string) {
    if (!this.enabled) throw new NotFoundException();
    const email = normalizeEmail(emailInput);
    const operationId = randomUUID();
    const user = await this.db.transaction(async tx => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [email]);
      const existing = await tx.query('SELECT user_id FROM account_email_identities WHERE email=$1', [email]);
      let accountId: string | undefined = existing.rows[0]?.user_id;
      if (!accountId) {
        const created = await tx.query('INSERT INTO user_accounts (phone_number) VALUES (NULL) RETURNING id');
        accountId = created.rows[0].id as string;
        await tx.query('INSERT INTO account_email_identities(email,user_id) VALUES ($1,$2)', [email, accountId]);
      }
      const account = await this.users.findById(accountId, tx);
      if (!account || !account.is_active || account.is_suspended) throw new ForbiddenException('Account unavailable');
      await this.audit.recordAuditIntent({ action: 'DEV_LOGIN', entityType: 'user_accounts',
        entityId: accountId, actorId: accountId, newValue: { operationId }, ipAddress: ip }, tx);
      return account as UserAccountRecord;
    });
    return this.auth.createVerifiedSession(user, { otpSessionId: operationId, code: '' } as any, ip, agent, operationId);
  }
}
