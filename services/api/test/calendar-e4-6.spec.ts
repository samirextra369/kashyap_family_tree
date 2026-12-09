import { UnprocessableEntityException } from '@nestjs/common';
import { EventAudienceScope } from '@kashyap/contracts';
import {
  assertOrganizerLinkedForFamilyScope,
  hasVerifiedPersonLink,
  isFamilyAudienceScope,
  ORGANIZER_NOT_LINKED_CODE,
  ORGANIZER_NOT_LINKED_MESSAGE,
} from '../src/modules/calendar/calendar-organizer-policy';
import {
  isEligibleForLateClaimerCatchUp,
  isEventDayReminderRemaining,
  selectRemainingReminderOffsets,
} from '../src/modules/calendar/calendar-late-claimer';

describe('E4-6 pure organizer link & late-claimer rules (AC-EVT-02-2, AC-G11-LATE-1)', () => {
  describe('isFamilyAudienceScope', () => {
    it('classifies FAMILY, IMMEDIATE_FAMILY, and INVITED_ONLY as family scopes', () => {
      expect(isFamilyAudienceScope(EventAudienceScope.FAMILY)).toBe(true);
      expect(isFamilyAudienceScope(EventAudienceScope.IMMEDIATE_FAMILY)).toBe(true);
      expect(isFamilyAudienceScope(EventAudienceScope.INVITED_ONLY)).toBe(true);
    });

    it('keeps PRIVATE, BRANCH, COMMUNITY, PUBLIC, and missing scopes outside family scope', () => {
      expect(isFamilyAudienceScope(EventAudienceScope.PRIVATE)).toBe(false);
      expect(isFamilyAudienceScope(EventAudienceScope.BRANCH)).toBe(false);
      expect(isFamilyAudienceScope(EventAudienceScope.COMMUNITY)).toBe(false);
      expect(isFamilyAudienceScope(EventAudienceScope.PUBLIC)).toBe(false);
      expect(isFamilyAudienceScope(null)).toBe(false);
      expect(isFamilyAudienceScope(undefined)).toBe(false);
    });
  });

  describe('hasVerifiedPersonLink', () => {
    const base = {
      accountId: 'acc-1',
      personId: 'person-1',
      personArchived: false,
      personClaimed: true,
      personClaimedUserId: 'acc-1',
    };

    it('returns true only when account has a non-archived claimed Person linked back to the account', () => {
      expect(hasVerifiedPersonLink(base)).toBe(true);
    });

    it('returns false when personId is missing, archived, unclaimed, or claimed by another account', () => {
      expect(hasVerifiedPersonLink(null)).toBe(false);
      expect(hasVerifiedPersonLink(undefined)).toBe(false);
      expect(hasVerifiedPersonLink({ ...base, personId: null })).toBe(false);
      expect(hasVerifiedPersonLink({ ...base, personArchived: true })).toBe(false);
      expect(hasVerifiedPersonLink({ ...base, personClaimed: false })).toBe(false);
      expect(hasVerifiedPersonLink({ ...base, personClaimedUserId: 'other-acc' })).toBe(false);
      expect(hasVerifiedPersonLink({ ...base, personClaimedUserId: null })).toBe(false);
    });
  });

  describe('assertOrganizerLinkedForFamilyScope (AC-EVT-02-2)', () => {
    const linked = {
      accountId: 'acc-1',
      personId: 'person-1',
      personArchived: false,
      personClaimed: true,
      personClaimedUserId: 'acc-1',
    };
    const unlinked = {
      accountId: 'acc-2',
      personId: null,
      personArchived: null,
      personClaimed: null,
      personClaimedUserId: null,
    };

    it('throws 422 ORGANIZER_NOT_LINKED with neutral copy for unlinked organizer on family scopes or genealogy selections', () => {
      for (const scope of [
        EventAudienceScope.FAMILY,
        EventAudienceScope.IMMEDIATE_FAMILY,
        EventAudienceScope.INVITED_ONLY,
      ]) {
        try {
          assertOrganizerLinkedForFamilyScope(scope, false, unlinked);
          throw new Error('Expected UnprocessableEntityException');
        } catch (err) {
          expect(err).toBeInstanceOf(UnprocessableEntityException);
          expect((err as UnprocessableEntityException).getResponse()).toEqual({
            statusCode: 422,
            code: ORGANIZER_NOT_LINKED_CODE,
            errorCode: ORGANIZER_NOT_LINKED_CODE,
            message: ORGANIZER_NOT_LINKED_MESSAGE,
          });
        }
      }

      expect(() => assertOrganizerLinkedForFamilyScope(EventAudienceScope.PRIVATE, true, unlinked)).toThrow(
        UnprocessableEntityException,
      );
    });

    it('allows unlinked users for PRIVATE/BRANCH/COMMUNITY/PUBLIC without selection, and linked organizers for family scopes', () => {
      for (const scope of [
        EventAudienceScope.PRIVATE,
        EventAudienceScope.BRANCH,
        EventAudienceScope.COMMUNITY,
        EventAudienceScope.PUBLIC,
      ]) {
        expect(() => assertOrganizerLinkedForFamilyScope(scope, false, unlinked)).not.toThrow();
      }
      for (const scope of [
        EventAudienceScope.FAMILY,
        EventAudienceScope.IMMEDIATE_FAMILY,
        EventAudienceScope.INVITED_ONLY,
      ]) {
        expect(() => assertOrganizerLinkedForFamilyScope(scope, true, linked)).not.toThrow();
      }
    });
  });

  describe('late-claimer pure reminder & catch-up predicates (AC-G11-LATE-1)', () => {
    it('keeps only offset reminders whose due_at is still in the future', () => {
      const now = new Date('2026-12-10T10:00:00.000Z');
      const startsAt = new Date('2026-12-10T12:00:00.000Z'); // 120 minutes away
      expect(selectRemainingReminderOffsets([10080, 1440, 60, 30], startsAt, now)).toEqual([60, 30]);
      expect(selectRemainingReminderOffsets([1440, 60], new Date('2026-12-10T10:00:00.000Z'), now)).toEqual([]);
      expect(selectRemainingReminderOffsets([60], new Date('2026-12-10T09:00:00.000Z'), now)).toEqual([]);
    });

    it('checks whether the 08:00 NPT event-day reminder applies to an upcoming event', () => {
      const now = new Date('2026-12-10T04:00:00.000Z'); // 09:45 NPT on 2026-12-10
      expect(isEventDayReminderRemaining(new Date('2026-12-10T14:00:00.000Z'), now)).toBe(true); // 19:45 NPT today
      expect(isEventDayReminderRemaining(new Date('2026-12-11T04:00:00.000Z'), now)).toBe(true); // tomorrow
      expect(isEventDayReminderRemaining(new Date('2026-12-10T03:00:00.000Z'), now)).toBe(false); // already passed
    });

    it('evaluates catch-up inbox eligibility strictly on active non-revoked snapshot slot and preferences', () => {
      const valid = {
        eventLifecycleState: 'ACTIVE',
        recurrenceRuleId: null,
        hostUserId: 'host-1',
        actorUserId: 'kamala-1',
        invitationRevokedAt: null,
        invitationPersonId: 'person-kamala',
        actorPersonId: 'person-kamala',
        actorHasVerifiedLink: true,
        inAppEnabled: true,
        familyEventsEnabled: true,
      };
      expect(isEligibleForLateClaimerCatchUp(valid)).toBe(true);
      expect(isEligibleForLateClaimerCatchUp({ ...valid, eventLifecycleState: 'CANCELLED' })).toBe(false);
      expect(isEligibleForLateClaimerCatchUp({ ...valid, recurrenceRuleId: 'rule-1' })).toBe(false);
      expect(isEligibleForLateClaimerCatchUp({ ...valid, actorUserId: 'host-1' })).toBe(false);
      expect(isEligibleForLateClaimerCatchUp({ ...valid, invitationRevokedAt: '2026-12-09T00:00:00Z' })).toBe(false);
      expect(isEligibleForLateClaimerCatchUp({ ...valid, invitationPersonId: 'other-person' })).toBe(false);
      expect(isEligibleForLateClaimerCatchUp({ ...valid, actorHasVerifiedLink: false })).toBe(false);
      expect(isEligibleForLateClaimerCatchUp({ ...valid, inAppEnabled: false })).toBe(false);
      expect(isEligibleForLateClaimerCatchUp({ ...valid, familyEventsEnabled: false })).toBe(false);
    });
  });
});
