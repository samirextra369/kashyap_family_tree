import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, Optional, ServiceUnavailableException } from '@nestjs/common';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { AnalyticsEventName, IssuePersonInvitationDto, PersonInvitationReceiptDto, Role } from '@kashyap/contracts';
import { DatabaseService } from '../../database/database.service';
import { AuditOutboxRepository } from '../../database/repositories/audit-outbox.repository';
import { UserRepository } from '../../database/repositories/user.repository';
import { canReviewEvidenceContext } from '../../media/evidence-access.policy';
import { AuthenticatedUser } from '../auth/decorators/current-user.decorator';
import { getJwtSecret } from '../auth/auth.constants';
import { normalizeEmail } from '../auth/email/email-auth.service';
import { allowedFields, textField, uuid } from '../../common/validation/request-fields';
import { readPersonalProfile } from '../profile/profile-onboarding';
import { AnalyticsService, daysSince } from '../analytics';

const activeClaims = ['PENDING_TIER1', 'PENDING_TIER2', 'CORRECTION_REQUESTED', 'RESUBMITTED', 'ESCALATED', 'DISPUTED'];
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

@Injectable()
export class PersonInvitationsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditOutboxRepository,
    private readonly users: UserRepository,
    @Optional() private readonly analytics?: AnalyticsService,
  ) {}

  private recipientHash(channel: string, value: string): string {
    return createHmac('sha256', getJwtSecret()).update(`person-invitation:${channel}:${value}`).digest('hex');
  }
  private normalizeRecipient(channel: unknown, value: unknown): string {
    if (typeof value !== 'string') throw new BadRequestException('Enter a verified recipient destination');
    if (channel === 'EMAIL') return normalizeEmail(value);
    if (channel === 'PHONE' && /^\+[1-9]\d{6,14}$/.test(value)) return value;
    throw new BadRequestException('Use EMAIL or PHONE with an international phone number');
  }
  private async actor(tx: any, id: string): Promise<AuthenticatedUser> {
    const account = (await tx.query('SELECT id,is_active,is_suspended,deleted_at FROM user_accounts WHERE id=$1 FOR SHARE', [id])).rows[0];
    if (!account?.is_active || account.is_suspended || account.deleted_at) throw new ForbiddenException('Active issuer required');
    const roles = (await tx.query('SELECT role,branch_id FROM user_roles WHERE user_id=$1 FOR SHARE', [id])).rows;
    return { id, phoneNumber: '', sessionId: '', roles: roles.map((r: any) => r.role), branchIds: roles.map((r: any) => r.branch_id).filter(Boolean),
      roleAssignments: roles.map((r: any) => ({ role: r.role, branchId: r.branch_id })) };
  }
  private async authority(tx: any, id: string, person: any, recipientId: string): Promise<void> {
    const actor = await this.actor(tx, id);
    if (!await canReviewEvidenceContext(tx, { kind: 'CLAIM', target_person_id: person.id, requester_user_id: recipientId, branch_id: person.branch_id }, actor)) {
      throw new ForbiddenException('An independent authorized reviewer for this branch is required');
    }
  }
  private targetAvailable(person: any): void {
    if (!person || person.is_archived || person.living_status !== 'LIVING' || !person.branch_id) throw new ConflictException('Person requires governed review');
    if (person.is_claimed || person.claimed_user_id) throw new ConflictException('Person is already claimed');
  }
  private async claimsClear(tx: any, personId: string, userId?: string): Promise<void> {
    const result = await tx.query(`SELECT id FROM profile_claims WHERE status=ANY($1::text[])
      AND (target_person_id=$2 OR claimant_user_id=$3) LIMIT 1`, [activeClaims, personId, userId || null]);
    if (result.rows.length) throw new ConflictException('An existing claim requires governed review');
  }
  private async verifiedDestination(tx: any, user: any, channel: string): Promise<string | undefined> {
    if (channel === 'PHONE') return user.is_phone_verified && user.phone_number ? user.phone_number : undefined;
    return (await tx.query('SELECT email FROM account_email_identities WHERE user_id=$1 AND verified_at IS NOT NULL FOR SHARE', [user.id])).rows[0]?.email;
  }
  private receipt(row: any, token?: string): PersonInvitationReceiptDto {
    return { id: row.id, expiresAt: new Date(row.expires_at).toISOString(), status: row.consumed_at ? 'REDEEMED' : row.revoked_at ? 'REVOKED' : new Date(row.expires_at).getTime() <= Date.now() ? 'EXPIRED' : 'PENDING',
      alreadyIssued: !token, ...(token ? { token } : {}), tokenRecovery: token ? 'RETURNED_ONCE' : 'REVOKE_AND_REISSUE' };
  }
  private async transaction<T>(run: (tx: any) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try { return await this.db.transaction(async tx => { await tx.query("SET LOCAL lock_timeout='5s'"); return run(tx); }); }
      catch (error: any) {
        if (['40P01', '40001'].includes(error?.code) && attempt < 1) continue;
        if (['40P01', '40001', '55P03'].includes(error?.code)) throw new ServiceUnavailableException('Identity operation is busy; retry the same request');
        throw error;
      }
    }
  }

  async issue(requester: AuthenticatedUser, body: IssuePersonInvitationDto): Promise<PersonInvitationReceiptDto> {
    allowedFields(body, ['creationKey', 'personId', 'recipient', 'expiresInHours', 'reason']);
    const key = uuid(body.creationKey, 'creation key'), personId = uuid(body.personId, 'Person');
    allowedFields(body.recipient, ['channel', 'value']);
    const destination = this.normalizeRecipient(body.recipient.channel, body.recipient.value);
    const channel = body.recipient.channel;
    const reason = textField(body.reason, 'Reason', 1000);
    const hours = body.expiresInHours ?? 24;
    if (!Number.isInteger(hours) || hours < 1 || hours > 168) throw new BadRequestException('Expiry must be 1–168 hours');
    const recipientHash = this.recipientHash(channel, destination);
    const payloadHash = hash(JSON.stringify({ personId, channel, recipientHash, hours, reason }));
    const token = randomBytes(32).toString('base64url');
    const receipt = await this.transaction(async tx => {
      // Serialize issuance retries for one issuer without exposing bearer material.
      await tx.query("SELECT pg_advisory_xact_lock(hashtext('person-invitation:'||$1::text))", [requester.id]);
      const person = (await tx.query('SELECT * FROM persons WHERE id=$1 FOR UPDATE', [personId])).rows[0];
      if (!person) throw new NotFoundException('Person unavailable');
      // Resolve a known recipient account only for independence, not auto-matching.
      const recipient = channel === 'EMAIL'
        ? (await tx.query('SELECT user_id AS id FROM account_email_identities WHERE email=$1', [destination])).rows[0]
        : (await tx.query('SELECT id FROM user_accounts WHERE phone_number=$1', [destination])).rows[0];
      await this.authority(tx, requester.id, person, recipient?.id || '');
      const existing = (await tx.query('SELECT * FROM person_link_invitations WHERE issuer_user_id=$1 AND creation_key=$2', [requester.id, key])).rows[0];
      if (existing) {
        if (existing.payload_hash !== payloadHash) throw new ConflictException('Creation key already used for another invitation');
        return this.receipt(existing);
      }
      this.targetAvailable(person);
      await this.claimsClear(tx, personId, recipient?.id);
      const row = (await tx.query(`INSERT INTO person_link_invitations(target_person_id,issuer_user_id,recipient_channel,recipient_hash,token_hash,creation_key,payload_hash,reason,expires_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,CURRENT_TIMESTAMP+($9::int * INTERVAL '1 hour')) RETURNING *`,
        [personId, requester.id, channel, recipientHash, hash(token), key, payloadHash, reason, hours])).rows[0];
      await this.audit.recordAuditIntent({ action: 'PERSON_LINK_INVITATION_ISSUED', entityType: 'PERSON_LINK_INVITATION', entityId: row.id, actorId: requester.id,
        newValue: { personId, channel, expiresAt: row.expires_at } }, tx);
      return this.receipt(row, token);
    });
    if (!receipt.alreadyIssued) {
      this.analytics?.record(AnalyticsEventName.LINK_PATH_STARTED, requester.id, { path: 'invitation' });
    }
    return receipt;
  }

  async redeem(requester: AuthenticatedUser, body: unknown) {
    allowedFields(body, ['token']);
    const token = (body as any).token;
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw new BadRequestException('Invalid invitation token');
    const outcome = await this.transaction(async tx => {
      const invitation = (await tx.query('SELECT * FROM person_link_invitations WHERE token_hash=$1 FOR UPDATE', [hash(token)])).rows[0];
      if (!invitation) throw new NotFoundException('Invitation unavailable');
      let user: any, person: any;
      const lockAccount = async () => { user = (await tx.query('SELECT * FROM user_accounts WHERE id=$1 FOR UPDATE', [requester.id])).rows[0]; };
      const lockPerson = async () => { person = (await tx.query('SELECT *,birth_date_ad::text AS birth_date_ad_text FROM persons WHERE id=$1 FOR UPDATE', [invitation.target_person_id])).rows[0]; };
      // Match the existing final-claim approval's deterministic account/Person order.
      if (requester.id < invitation.target_person_id) { await lockAccount(); await lockPerson(); } else { await lockPerson(); await lockAccount(); }
      if (!user?.is_active || user.is_suspended || user.deleted_at) throw new ForbiddenException('Active account required');
      const destination = await this.verifiedDestination(tx, user, invitation.recipient_channel);
      if (!destination || !timingSafeEqual(Buffer.from(this.recipientHash(invitation.recipient_channel, destination), 'hex'), Buffer.from(invitation.recipient_hash, 'hex'))) {
        throw new ForbiddenException('Invitation is unavailable for this verified account');
      }
      if (invitation.consumed_at) {
        if (invitation.consumed_by === user.id && user.person_id === person?.id && person?.claimed_user_id === user.id && !person.is_archived && person.is_claimed) {
          return { response: { status: 'LINKED' as const, personId: person.id, alreadyRedeemed: true }, daysSinceProfile: 0 };
        }
        throw new ConflictException('Invitation has already been used');
      }
      if (invitation.revoked_at || new Date(invitation.expires_at).getTime() <= Date.now()) throw new ConflictException('Invitation has expired or been revoked');
      this.targetAvailable(person);
      if (user.person_id) throw new ConflictException('Account is already linked; governed review is required');
      if (!readPersonalProfile(typeof user.unlinked_profile === 'string' ? JSON.parse(user.unlinked_profile)?.personalProfile : user.unlinked_profile?.personalProfile)) {
        throw new ConflictException('Complete your personal profile before connecting family');
      }
      await this.authority(tx, invitation.issuer_user_id, person, user.id);
      await this.claimsClear(tx, person.id, user.id);
      // This follows canonical claim approval: no new Person, parents or spouses.
      await tx.query('UPDATE user_accounts SET person_id=$1,updated_at=NOW() WHERE id=$2', [person.id, user.id]);
      await tx.query('UPDATE persons SET claimed_user_id=$1,is_claimed=true,version=version+1,updated_at=NOW() WHERE id=$2', [user.id, person.id]);
      // A trusted identity link grants member access in this branch, never authority roles.
      await this.users.assignRole(user.id, Role.VERIFIED_MEMBER, person.branch_id, invitation.issuer_user_id, tx);
      await tx.query('UPDATE person_link_invitations SET consumed_at=CURRENT_TIMESTAMP,consumed_by=$1 WHERE id=$2', [user.id, invitation.id]);
      await this.audit.recordAuditIntent({ action: 'PERSON_LINK_INVITATION_REDEEMED', entityType: 'PERSON_LINK_INVITATION', entityId: invitation.id, actorId: user.id,
        newValue: { personId: person.id, issuerId: invitation.issuer_user_id, role: Role.VERIFIED_MEMBER, branchId: person.branch_id } }, tx);
      const profileAudit = (await tx.query(
        `SELECT created_at FROM audit_outbox WHERE entity_type = 'USER_ACCOUNT' AND entity_id = $1 AND action = 'PERSONAL_PROFILE_COMPLETED' ORDER BY created_at ASC LIMIT 1`,
        [user.id],
      )).rows[0];
      const daysSinceProfile = daysSince(profileAudit?.created_at ?? user.min_age_attested_at ?? user.created_at);
      return { response: { status: 'LINKED' as const, personId: person.id, alreadyRedeemed: false }, daysSinceProfile };
    });
    if (!outcome.response.alreadyRedeemed) {
      this.analytics?.record(AnalyticsEventName.LINK_COMPLETED, requester.id, {
        path: 'invitation',
        days_since_profile: outcome.daysSinceProfile,
      });
    }
    return outcome.response;
  }

  async revoke(requester: AuthenticatedUser, invitationId: string, body: unknown) {
    const id = uuid(invitationId, 'invitation');
    allowedFields(body, ['reason']);
    const reason = textField((body as any).reason, 'Reason', 1000);
    return this.transaction(async tx => {
      const invitation = (await tx.query('SELECT * FROM person_link_invitations WHERE id=$1 FOR UPDATE', [id])).rows[0];
      if (!invitation) throw new NotFoundException('Invitation unavailable');
      const person = (await tx.query('SELECT * FROM persons WHERE id=$1 FOR SHARE', [invitation.target_person_id])).rows[0];
      await this.authority(tx, requester.id, person, invitation.consumed_by || '');
      if (invitation.consumed_at) throw new ConflictException('A consumed invitation requires governed identity review');
      if (!invitation.revoked_at) {
        await tx.query('UPDATE person_link_invitations SET revoked_at=CURRENT_TIMESTAMP,revoked_by=$1,revocation_reason=$2 WHERE id=$3', [requester.id, reason, id]);
        await this.audit.recordAuditIntent({ action: 'PERSON_LINK_INVITATION_REVOKED', entityType: 'PERSON_LINK_INVITATION', entityId: id, actorId: requester.id,
          newValue: { revoked: true } }, tx);
      }
      return { id, revoked: true };
    });
  }

  async listPending(requester: AuthenticatedUser, target: string): Promise<PersonInvitationReceiptDto[]> {
    const id = uuid(target, 'Person');
    return this.transaction(async tx => {
      const person = (await tx.query('SELECT id,branch_id FROM persons WHERE id=$1 FOR SHARE', [id])).rows[0];
      if (!person) throw new NotFoundException('Person unavailable');
      await this.authority(tx, requester.id, person, '');
      const result = await tx.query(`SELECT id,expires_at FROM person_link_invitations
        WHERE target_person_id=$1 AND issuer_user_id=$2 AND revoked_at IS NULL AND consumed_at IS NULL
          AND expires_at>CURRENT_TIMESTAMP ORDER BY created_at DESC,id LIMIT 50`, [id, requester.id]);
      return result.rows.map((row: { id: string; expires_at: Date }) => this.receipt(row));
    });
  }
}
