/**
 * Retention schedule (docs/redesign/19 section 2) as data. Each category names one physical table, the
 * rows past their period, and either a hard delete or a column scrub. `$1` is the run time (timestamptz).
 *
 * Never listed here, by design: persons, person_names, facts, parent_links/spouse_links (invariant I-1),
 * audit_outbox / audit events, and anything not in the section 2 table.
 */
export interface RetentionCategory {
  key: string;
  table: string;
  pk: string;
  /** Predicate selecting rows that are past retention and not yet purged (must become false after the action). */
  where: string;
  /** Absent = hard delete. Present = UPDATE ... SET <set>. */
  set?: string;
}

const closedClaim = `status IN ('APPROVED','REJECTED','WITHDRAWN','REVOKED','EXPIRED','SUPERSEDED')`;

export const RETENTION_CATEGORIES: readonly RetentionCategory[] = [
  {
    key: 'sessions', table: 'user_sessions', pk: 'id',
    where: `(revoked_at < $1::timestamptz - interval '30 days' OR expires_at < $1::timestamptz - interval '30 days')`,
  },
  {
    key: 'push_tokens', table: 'push_token_registrations', pk: 'id',
    where: `updated_at < $1::timestamptz - interval '90 days'`,
  },
  {
    key: 'device_push_tokens', table: 'devices', pk: 'id',
    where: `push_token IS NOT NULL AND last_active_at < $1::timestamptz - interval '90 days'`,
    set: `push_token = NULL`,
  },
  {
    key: 'access_invite_destinations', table: 'access_invites', pk: 'id',
    where: `destination_purged_at IS NULL AND
      COALESCE(used_at, revoked_at, expires_at) < $1::timestamptz - interval '90 days'
      AND (status IN ('used','revoked','expired') OR expires_at < $1::timestamptz - interval '90 days')`,
    set: `destination_hash = NULL, destination_hint = '', destination_purged_at = $1::timestamptz`,
  },
  {
    // Rows with push delivery evidence are immutable (trigger in migration 057) and are left alone.
    key: 'notification_dispatches', table: 'notification_dispatches', pk: 'id',
    where: `created_at < $1::timestamptz - interval '90 days'
      AND delivery_status NOT IN ('PENDING','RECONCILIATION_REQUIRED')
      AND NOT EXISTS (SELECT 1 FROM push_delivery_attempts a WHERE a.dispatch_id = notification_dispatches.id)`,
  },
  {
    key: 'inbox_items', table: 'notification_inbox', pk: 'id',
    where: `created_at < $1::timestamptz - interval '1 year'`,
  },
  {
    key: 'community_post_report_reporters', table: 'community_reports', pk: 'id',
    where: `reporter_user_id IS NOT NULL AND status <> 'OPEN'
      AND COALESCE(resolved_at, created_at) < $1::timestamptz - interval '2 years'`,
    set: `reporter_user_id = NULL`,
  },
  {
    key: 'community_comment_report_reporters', table: 'community_comment_reports', pk: 'sequence',
    where: `reporter_user_id IS NOT NULL AND status <> 'OPEN'
      AND COALESCE(resolved_at, created_at) < $1::timestamptz - interval '2 years'`,
    set: `reporter_user_id = NULL`,
  },
  {
    key: 'chat_report_reporters', table: 'chat_message_reports', pk: 'id',
    where: `reporter_id IS NOT NULL AND status <> 'OPEN'
      AND COALESCE(resolved_at, created_at) < $1::timestamptz - interval '2 years'`,
    set: `reporter_id = NULL`,
  },
  {
    // Removed comments only; a comment with replies or a report is kept (their FKs are RESTRICT).
    key: 'removed_community_comments', table: 'community_comments', pk: 'id',
    where: `deleted_at < $1::timestamptz - interval '180 days'
      AND NOT EXISTS (SELECT 1 FROM community_comments c WHERE c.parent_comment_id = community_comments.id)
      AND NOT EXISTS (SELECT 1 FROM community_comment_reports r WHERE r.comment_id = community_comments.id)`,
  },
  {
    key: 'closed_claim_payloads', table: 'profile_claims', pk: 'id',
    where: `personal_data_redacted_at IS NULL AND ${closedClaim}
      AND updated_at < $1::timestamptz - interval '2 years'`,
    set: `relationship_description = '', known_family_members = NULL, review_notes = NULL, personal_data_redacted_at = $1::timestamptz`,
  },
  {
    key: 'closed_change_request_payloads', table: 'genealogy_change_requests', pk: 'id',
    where: `personal_data_redacted_at IS NULL AND ${closedClaim}
      AND updated_at < $1::timestamptz - interval '2 years'`,
    set: `proposed_changes = '{}'::jsonb, current_snapshot = NULL, reason = '', review_notes = NULL, personal_data_redacted_at = $1::timestamptz`,
  },
  {
    key: 'closed_link_request_payloads', table: 'link_requests', pk: 'id',
    where: `personal_data_redacted_at IS NULL
      AND status IN ('committed','declined','withdrawn','expired','reverted')
      AND updated_at < $1::timestamptz - interval '2 years'`,
    set: `review_reason = NULL, review_candidate_ids = NULL, review_candidates = NULL, personal_data_redacted_at = $1::timestamptz`,
  },
];
