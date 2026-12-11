/**
 * SQL predicate (R1-8 / NTF-04): a birthday notice is still deliverable and openable. It rechecks, at the
 * last boundary, that the recipient is still on the roster, the Person is still LIVING, not archived and
 * not privacy-redacted, and that no block exists in either direction between the recipient and any account
 * of the birthday Person. Alias arguments are internal SQL identifiers, never request values.
 */
export function birthdayNoticeStillValid(outboxId: string, userId: string): string {
  return `EXISTS(SELECT 1 FROM birthday_notification_recipients bnr
    JOIN birthday_occurrences bo ON bo.id=bnr.occurrence_id
    JOIN persons bp ON bp.id=bo.person_id
    WHERE bnr.outbox_id=${outboxId} AND bnr.user_id=${userId}
      AND bp.living_status='LIVING' AND bp.is_archived=FALSE AND bp.privacy_redacted_at IS NULL
      AND bp.death_date_ad IS NULL AND bp.death_date_bs IS NULL AND bp.death_year_bs IS NULL
      AND NOT EXISTS(SELECT 1 FROM chat_blocks bb JOIN user_accounts ba ON ba.person_id=bp.id
        WHERE (bb.blocker_id=${userId} AND bb.blocked_id=ba.id) OR (bb.blocker_id=ba.id AND bb.blocked_id=${userId})))`;
}

/** The Person a delivered birthday inbox item points at, only while the notice is still valid. */
export function birthdayNoticePersonId(outboxId: string, userId: string): string {
  return `(SELECT bo.person_id FROM birthday_notification_recipients bnr JOIN birthday_occurrences bo ON bo.id=bnr.occurrence_id
    WHERE bnr.outbox_id=${outboxId} AND bnr.user_id=${userId} AND ${birthdayNoticeStillValid(outboxId, userId)})`;
}
