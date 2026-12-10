import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { DatabaseService } from '../../database/database.service';
import { AuditOutboxRepository } from '../../database/repositories/audit-outbox.repository';

/**
 * R1-1 self-service export (doc 19 §3, "Access / export").
 *
 * Only the requesting member's own data: their account contact, their claimed Person's
 * facts and names, claims they filed, their RSVPs, messages they sent, posts and comments
 * they wrote, media they uploaded (metadata), and their preferences.
 *
 * Never included: other members' identities (no reviewer, creator or participant ids),
 * other people's messages, reviewer notes, storage keys, tokens, sessions or OTP data.
 * The audit row records counts only.
 */
export const DATA_EXPORT_RATE_LIMIT_MINUTES = 10;
export const DATA_EXPORT_SECTION_CAP = 20000;
export const DATA_EXPORT_AUDIT_ACTION = 'ACCOUNT_DATA_EXPORTED';

type Row = Record<string, unknown>;

export interface AccountDataExport {
  format: 'kashyap-account-export';
  version: 1;
  generatedAt: string;
  account: Row | null;
  person: Row | null;
  personNames: Row[];
  claims: Row[];
  rsvps: Row[];
  messages: Row[];
  communityPosts: Row[];
  communityComments: Row[];
  mediaUploads: Row[];
  notificationPreferences: Row | null;
  truncated: string[];
  notes: string[];
}

@Injectable()
export class ProfileExportService {
  constructor(
    private readonly db: DatabaseService,
    private readonly auditOutboxRepo: AuditOutboxRepository,
  ) {}

  async exportAccount(userId: string, now: Date = new Date()): Promise<AccountDataExport> {
    const recent = await this.db.query(
      `SELECT 1 FROM audit_outbox WHERE action = $1 AND entity_id = $2
         AND created_at > $3::timestamptz - make_interval(mins => $4) LIMIT 1`,
      [DATA_EXPORT_AUDIT_ACTION, userId, now.toISOString(), DATA_EXPORT_RATE_LIMIT_MINUTES],
    );
    if (recent.rows.length) {
      throw new HttpException(
        { statusCode: 429, code: 'DATA_EXPORT_RATE_LIMITED', errorCode: 'DATA_EXPORT_RATE_LIMITED',
          message: 'An export was prepared recently. Please try again in a few minutes.' },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const cap = DATA_EXPORT_SECTION_CAP;
    const truncated: string[] = [];
    const capped = (name: string, rows: Row[]): Row[] => {
      if (rows.length > cap) { truncated.push(name); return rows.slice(0, cap); }
      return rows;
    };

    const account = (await this.db.query(
      `SELECT a.id, a.phone_number AS "phoneNumber", e.email, e.verified_at AS "emailVerifiedAt",
              a.preferred_language AS "preferredLanguage", a.consent_given AS "consentGiven",
              a.consent_version AS "consentVersion", a.consent_timestamp AS "consentTimestamp",
              a.created_at AS "createdAt"
         FROM user_accounts a LEFT JOIN account_email_identities e ON e.user_id = a.id
        WHERE a.id = $1`, [userId])).rows[0] ?? null;

    const person = (await this.db.query(
      `SELECT p.id, p.gender, p.living_status AS "livingStatus", p.generation,
              p.birth_year_bs AS "birthYearBs", p.birth_date_bs AS "birthDateBs",
              p.birth_date_ad::text AS "birthDateAd", p.birth_place AS "birthPlace",
              p.gotra, p.kuldevata, p.mool_ghar AS "moolGhar", p.current_address AS "currentAddress",
              p.occupation, p.education, p.biography,
              p.phone_visibility AS "phoneVisibility", p.address_visibility AS "addressVisibility",
              p.dob_visibility AS "dobVisibility", p.created_at AS "createdAt", p.updated_at AS "updatedAt"
         FROM persons p JOIN user_accounts a ON a.person_id = p.id
        WHERE a.id = $1 AND p.claimed_user_id = $1`, [userId])).rows[0] ?? null;

    const personNames = person ? (await this.db.query(
      `SELECT language, first_name AS "firstName", middle_name AS "middleName", last_name AS "lastName",
              full_name AS "fullName", is_primary AS "isPrimary"
         FROM person_names WHERE person_id = $1 ORDER BY is_primary DESC, created_at`, [person.id])).rows : [];

    const claims = (await this.db.query(
      `SELECT id, target_person_id AS "targetPersonId", status,
              relationship_description AS "relationshipDescription",
              known_family_members AS "knownFamilyMembers", statement_of_truth AS "statementOfTruth",
              created_at AS "createdAt", reviewed_at AS "decidedAt"
         FROM profile_claims WHERE claimant_user_id = $1 ORDER BY created_at LIMIT $2`, [userId, cap + 1])).rows;

    const rsvps = (await this.db.query(
      `SELECT i.event_id AS "eventId", e.title AS "eventTitle", e.starts_at AS "eventStartsAt",
              i.rsvp_status AS "rsvpStatus", i.notes, i.updated_at AS "updatedAt"
         FROM event_invitations i JOIN calendar_events e ON e.id = i.event_id
        WHERE i.invited_user_id = $1 AND i.revoked_at IS NULL
        ORDER BY i.updated_at LIMIT $2`, [userId, cap + 1])).rows;

    const messages = (await this.db.query(
      `SELECT id, conversation_id AS "conversationId", message_text AS "text", event_id AS "eventId",
              created_at AS "createdAt"
         FROM chat_messages WHERE sender_id = $1 AND deleted_at IS NULL
        ORDER BY created_at LIMIT $2`, [userId, cap + 1])).rows;

    const communityPosts = (await this.db.query(
      `SELECT id, title, content, category, status, created_at AS "createdAt", updated_at AS "updatedAt"
         FROM community_posts WHERE author_user_id = $1 AND deleted_at IS NULL
        ORDER BY created_at LIMIT $2`, [userId, cap + 1])).rows;

    const communityComments = (await this.db.query(
      `SELECT id, post_id AS "postId", content, created_at AS "createdAt"
         FROM community_comments WHERE author_user_id = $1 AND deleted_at IS NULL
        ORDER BY created_at LIMIT $2`, [userId, cap + 1])).rows;

    const mediaUploads = (await this.db.query(
      `SELECT id, file_name AS "fileName", mime_type AS "mimeType", byte_size AS "byteSize",
              created_at AS "createdAt"
         FROM media_assets WHERE uploader_user_id = $1 ORDER BY created_at LIMIT $2`, [userId, cap + 1])).rows;

    const notificationPreferences = (await this.db.query(
      `SELECT push_enabled AS "pushEnabled", sms_enabled AS "smsEnabled",
              family_events_enabled AS "familyEventsEnabled", community_posts_enabled AS "communityPostsEnabled"
         FROM notification_preferences WHERE user_id = $1`, [userId])).rows[0] ?? null;

    const result: AccountDataExport = {
      format: 'kashyap-account-export',
      version: 1,
      generatedAt: now.toISOString(),
      account,
      person,
      personNames,
      claims: capped('claims', claims),
      rsvps: capped('rsvps', rsvps),
      messages: capped('messages', messages),
      communityPosts: capped('communityPosts', communityPosts),
      communityComments: capped('communityComments', communityComments),
      mediaUploads: capped('mediaUploads', mediaUploads),
      notificationPreferences,
      truncated,
      notes: [
        'Contains only data about you or written by you. Other members\' details are not included.',
        'Media files are listed by name; download them from the app while signed in.',
        'Family-tree records you did not write are kept under the family genealogy policy; ask an administrator to correct them.',
      ],
    };

    await this.auditOutboxRepo.recordAuditIntent({
      action: DATA_EXPORT_AUDIT_ACTION, entityType: 'USER_ACCOUNT', entityId: userId,
      actorId: userId, actorRole: 'MEMBER', oldValue: {},
      newValue: {
        hasPerson: person !== null,
        counts: {
          claims: result.claims.length, rsvps: result.rsvps.length, messages: result.messages.length,
          communityPosts: result.communityPosts.length, communityComments: result.communityComments.length,
          mediaUploads: result.mediaUploads.length,
        },
        truncated,
      },
    });
    return result;
  }
}
