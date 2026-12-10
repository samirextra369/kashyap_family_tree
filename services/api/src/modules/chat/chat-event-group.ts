import { LivingStatus } from '@kashyap/contracts';

export interface EventGroupResponse {
  id: string;
  type: string;
  eventId: string;
  title: string;
  description: string;
  isParticipant: boolean;
  myRole: string | null;
  version: number;
  memberCount: number;
}

export interface DerivedEventMemberRow {
  user_id: string;
  person_id: string | null;
  birth_year_bs: number | null;
  birth_date_bs: string | null;
  birth_date_ad?: string | null;
  living_status: LivingStatus | null;
  is_minor_protected: boolean | null;
  is_archived: boolean | null;
}

export interface AgeEligibilityChecker {
  isMinorOrUncertainAge(person: {
    is_minor_protected?: boolean;
    birth_year_bs?: number;
    birth_date_bs?: string;
    birth_date_ad?: string | Date | null;
    living_status?: LivingStatus;
  }): boolean;
}

const DEFAULT_EVENT_GROUP_TITLE = 'Event group';
const MAX_GROUP_TITLE_LENGTH = 150;

/** Derives a bounded chat conversation title from the calendar event title without inventing dates. */
export function formatEventGroupTitle(rawTitle: string | null | undefined): string {
  if (typeof rawTitle !== 'string') return DEFAULT_EVENT_GROUP_TITLE;
  const trimmed = rawTitle.trim().slice(0, MAX_GROUP_TITLE_LENGTH).trim();
  return trimmed.length > 0 ? trimmed : DEFAULT_EVENT_GROUP_TITLE;
}

/** Filters server-derived candidate accounts to distinct non-archived, non-minor eligible accounts. */
export function selectEligibleEventMemberIds(
  candidates: ReadonlyArray<DerivedEventMemberRow>,
  creatorUserId: string,
  privacy: AgeEligibilityChecker,
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const row of candidates) {
    if (!row.user_id || row.user_id === creatorUserId || seen.has(row.user_id)) continue;
    if (row.person_id) {
      if (row.is_archived) continue;
      if (
        privacy.isMinorOrUncertainAge({
          is_minor_protected: row.is_minor_protected ?? undefined,
          birth_year_bs: row.birth_year_bs ?? undefined,
          birth_date_bs: row.birth_date_bs ?? undefined,
          birth_date_ad: row.birth_date_ad ?? undefined,
          living_status: row.living_status ?? undefined,
        })
      ) {
        continue;
      }
    }
    seen.add(row.user_id);
    result.push(row.user_id);
  }
  return result;
}
