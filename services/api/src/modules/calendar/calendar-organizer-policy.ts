import { UnprocessableEntityException } from '@nestjs/common';
import { EventAudienceScope } from '@kashyap/contracts';

export const ORGANIZER_NOT_LINKED_CODE = 'ORGANIZER_NOT_LINKED';
export const ORGANIZER_NOT_LINKED_MESSAGE = 'Link to the family tree to invite relatives';

const FAMILY_AUDIENCE_SCOPES: ReadonlySet<string> = new Set([
  EventAudienceScope.FAMILY,
  EventAudienceScope.IMMEDIATE_FAMILY,
  EventAudienceScope.INVITED_ONLY,
]);

export interface OrganizerPersonLink {
  accountId: string | null | undefined;
  personId: string | null | undefined;
  personArchived: boolean | null | undefined;
  personClaimed: boolean | null | undefined;
  personClaimedUserId: string | null | undefined;
}

/** True when the event audience scope invites family or tree relatives. */
export function isFamilyAudienceScope(scope?: string | null): boolean {
  return typeof scope === 'string' && FAMILY_AUDIENCE_SCOPES.has(scope);
}

/** True only when the account holds a verified, non-archived claimed Person link. */
export function hasVerifiedPersonLink(link?: OrganizerPersonLink | null): boolean {
  if (!link) return false;
  return (
    typeof link.accountId === 'string' &&
    link.accountId.length > 0 &&
    typeof link.personId === 'string' &&
    link.personId.length > 0 &&
    link.personArchived === false &&
    link.personClaimed === true &&
    link.personClaimedUserId === link.accountId
  );
}

/** Rejects family-scope event publishing/previewing by an unlinked organizer with 422 ORGANIZER_NOT_LINKED. */
export function assertOrganizerLinkedForFamilyScope(
  scope: string | null | undefined,
  hasGenealogySelection: boolean,
  link: OrganizerPersonLink | null | undefined,
): void {
  if ((isFamilyAudienceScope(scope) || hasGenealogySelection) && !hasVerifiedPersonLink(link)) {
    throw new UnprocessableEntityException({
      statusCode: 422,
      code: ORGANIZER_NOT_LINKED_CODE,
      errorCode: ORGANIZER_NOT_LINKED_CODE,
      message: ORGANIZER_NOT_LINKED_MESSAGE,
    });
  }
}
