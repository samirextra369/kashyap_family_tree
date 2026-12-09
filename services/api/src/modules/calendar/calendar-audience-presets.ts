import { BadRequestException, ForbiddenException } from '@nestjs/common';
import type {
  CalendarAudienceGroupDto,
  CalendarAudienceRecipientDto,
  GenealogyAudienceSelection,
  PrivacyVisibility,
  Role,
} from '@kashyap/contracts';
import { allowedFields, uuid } from '../../common/validation/request-fields';
import { PrivacyEngineService, ViewerContext } from '../genealogy';

export interface PresetQueryExecutor {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

export interface PresetPersonRow {
  id: string;
  version: number;
  branch_id: string;
  generation: number;
  profile_visibility: PrivacyVisibility;
  is_minor_protected: boolean;
  is_archived: boolean;
  claimed_user_id?: string | null;
}

export interface PresetBasisNode {
  id: string;
  version: number;
  branch_id: string;
  generation: number;
  profile_visibility: PrivacyVisibility;
  is_minor_protected: boolean;
  is_archived: boolean;
}

export interface PresetBasisEdge {
  id: string;
  kind: 'parent_of' | 'union_with';
  parent_id?: string;
  child_id?: string;
  parent_type?: string;
  person_id?: string;
  spouse_id?: string;
  status?: string;
  confidence: string;
}

export interface PresetRecipientRow {
  userId: string;
  personId: string | null;
  name: string;
  roles: string[];
}

export type DefaultAudienceSelection = Extract<GenealogyAudienceSelection, { type: 'DEFAULT' }>;
export type BothFamiliesAudienceSelection = Extract<GenealogyAudienceSelection, { type: 'BOTH_FAMILIES' }>;

const MAX_EDIT_IDS = 200;
const MAX_DESCENDANT_DEPTH = 12;

export function formatRelativesWithoutAppLabel(count: number): string | null {
  if (count <= 0) return null;
  return count === 1 ? '1 relative without the app' : `${count} relatives without the app`;
}

function normalizeUuidList(value: unknown, label: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_EDIT_IDS) {
    throw new BadRequestException(`Provide up to ${MAX_EDIT_IDS} valid ${label} IDs`);
  }
  const normalized = value.map((item) => uuid(item, label).toLowerCase());
  const unique = [...new Set(normalized)].sort();
  return unique.length > 0 ? unique : undefined;
}

export function parseDefaultOrBothFamiliesSelection(
  input: Record<string, unknown>,
): DefaultAudienceSelection | BothFamiliesAudienceSelection {
  if (input.type === 'DEFAULT') {
    allowedFields(input, ['type', 'includePersonIds', 'excludePersonIds', 'includeUserIds', 'excludeUserIds']);
    const includePersonIds = normalizeUuidList(input.includePersonIds, 'included person');
    const excludePersonIds = normalizeUuidList(input.excludePersonIds, 'excluded person');
    const includeUserIds = normalizeUuidList(input.includeUserIds, 'included user');
    const excludeUserIds = normalizeUuidList(input.excludeUserIds, 'excluded user');
    return {
      type: 'DEFAULT',
      ...(includePersonIds ? { includePersonIds } : {}),
      ...(excludePersonIds ? { excludePersonIds } : {}),
      ...(includeUserIds ? { includeUserIds } : {}),
      ...(excludeUserIds ? { excludeUserIds } : {}),
    };
  }

  allowedFields(input, [
    'type',
    'partnerAPersonId',
    'partnerBPersonId',
    'includePersonIds',
    'excludePersonIds',
    'includeUserIds',
    'excludeUserIds',
  ]);
  const partnerAPersonId =
    input.partnerAPersonId !== undefined && input.partnerAPersonId !== null
      ? uuid(input.partnerAPersonId, 'partner A').toLowerCase()
      : undefined;
  const partnerBPersonId =
    input.partnerBPersonId !== undefined && input.partnerBPersonId !== null
      ? uuid(input.partnerBPersonId, 'partner B').toLowerCase()
      : undefined;

  if (partnerAPersonId && partnerBPersonId && partnerAPersonId === partnerBPersonId) {
    throw new BadRequestException('Choose two distinct partners for both families');
  }

  const includePersonIds = normalizeUuidList(input.includePersonIds, 'included person');
  const excludePersonIds = normalizeUuidList(input.excludePersonIds, 'excluded person');
  const includeUserIds = normalizeUuidList(input.includeUserIds, 'included user');
  const excludeUserIds = normalizeUuidList(input.excludeUserIds, 'excluded user');

  if (!partnerBPersonId && !includePersonIds?.length && !includeUserIds?.length) {
    throw new BadRequestException('Both families requires a second partner or custom include');
  }

  return {
    type: 'BOTH_FAMILIES',
    ...(partnerAPersonId ? { partnerAPersonId } : {}),
    ...(partnerBPersonId ? { partnerBPersonId } : {}),
    ...(includePersonIds ? { includePersonIds } : {}),
    ...(excludePersonIds ? { excludePersonIds } : {}),
    ...(includeUserIds ? { includeUserIds } : {}),
    ...(excludeUserIds ? { excludeUserIds } : {}),
  };
}

export function stripClaimedUserForBasis(node: PresetPersonRow): PresetBasisNode {
  return {
    id: node.id,
    version: node.version,
    branch_id: node.branch_id,
    generation: node.generation,
    profile_visibility: node.profile_visibility,
    is_minor_protected: node.is_minor_protected,
    is_archived: node.is_archived,
  };
}

function visibleNodes(
  rows: ReadonlyArray<PresetPersonRow>,
  privacy: PrivacyEngineService,
  viewer: ViewerContext,
): PresetPersonRow[] {
  return rows.filter((row) => privacy.isRecordVisible(row, viewer));
}

export interface DefaultSubgraphResult {
  anchor: PresetPersonRow;
  basisNodes: PresetPersonRow[];
  memberPersonIds: Set<string>;
}

/**
 * Resolves the D-03 default audience subgraph for `anchorPersonId`:
 * verified descendants of the anchor's paternal and maternal grandparents plus 1-hop spouses
 * (including ex-spouses). Falls back to verified parents (if no grandparents exist) or anchor
 * itself (if no parents exist) so root-generation organizers still reach their descendants.
 */
export async function resolveDefaultFamilySubgraph(params: {
  tx: PresetQueryExecutor;
  anchorPersonId: string;
  actorPersonId: string | null;
  visibleSql: string;
  maxPersons: number;
  privacy: PrivacyEngineService;
  viewer: ViewerContext;
}): Promise<DefaultSubgraphResult> {
  const { tx, anchorPersonId, actorPersonId, visibleSql, maxPersons, privacy, viewer } = params;
  const isSelfAnchor = actorPersonId !== null && anchorPersonId === actorPersonId;
  const anchorWhere = isSelfAnchor ? 'p.is_archived = FALSE' : visibleSql;

  const anchorRow = (
    await tx.query<PresetPersonRow>(
      `SELECT p.id, p.version, p.branch_id, p.generation, p.profile_visibility, p.is_minor_protected, p.is_archived, p.claimed_user_id
       FROM persons p
       WHERE p.id = $1 AND ${anchorWhere}`,
      [anchorPersonId],
    )
  ).rows[0];

  if (!anchorRow || (!isSelfAnchor && !privacy.isRecordVisible(anchorRow, viewer))) {
    throw new ForbiddenException('Partner is unavailable');
  }

  const parentRows = visibleNodes(
    (
      await tx.query<PresetPersonRow>(
        `SELECT DISTINCT p.id, p.version, p.branch_id, p.generation, p.profile_visibility, p.is_minor_protected, p.is_archived, p.claimed_user_id
         FROM parent_links l
         JOIN persons p ON p.id = l.parent_id
         WHERE l.child_id = $1
           AND l.confidence = 'VERIFIED'
           AND l.parent_type IN ('BIOLOGICAL', 'ADOPTIVE')
           AND ${visibleSql}
         ORDER BY p.id`,
        [anchorPersonId],
      )
    ).rows,
    privacy,
    viewer,
  );

  const parentIds = parentRows.map((p) => p.id);
  const grandparentRows =
    parentIds.length > 0
      ? visibleNodes(
          (
            await tx.query<PresetPersonRow>(
              `SELECT DISTINCT p.id, p.version, p.branch_id, p.generation, p.profile_visibility, p.is_minor_protected, p.is_archived, p.claimed_user_id
               FROM parent_links l
               JOIN persons p ON p.id = l.parent_id
               WHERE l.child_id = ANY($1::uuid[])
                 AND l.confidence = 'VERIFIED'
                 AND l.parent_type IN ('BIOLOGICAL', 'ADOPTIVE')
                 AND ${visibleSql}
               ORDER BY p.id`,
              [parentIds],
            )
          ).rows,
          privacy,
          viewer,
        )
      : [];

  const rootIds =
    grandparentRows.length > 0
      ? grandparentRows.map((g) => g.id)
      : parentRows.length > 0
        ? parentIds
        : [anchorPersonId];

  const allowSelfRoot = rootIds.length === 1 && rootIds[0] === anchorPersonId && isSelfAnchor;

  const descendantRows = visibleNodes(
    (
      await tx.query<PresetPersonRow>(
        `WITH RECURSIVE walk(id, depth) AS (
           SELECT p.id, 0
           FROM persons p
           WHERE p.id = ANY($1::uuid[])
             AND p.is_archived = FALSE
             AND (${visibleSql} OR ($2::boolean = TRUE AND p.id = $3::uuid))
           UNION
           SELECT l.child_id, w.depth + 1
           FROM walk w
           JOIN parent_links l
             ON l.parent_id = w.id
            AND l.confidence = 'VERIFIED'
            AND l.parent_type IN ('BIOLOGICAL', 'ADOPTIVE')
           JOIN persons p
             ON p.id = l.child_id
            AND ${visibleSql}
           WHERE w.depth < ${MAX_DESCENDANT_DEPTH}
         )
         SELECT DISTINCT p.id, p.version, p.branch_id, p.generation, p.profile_visibility, p.is_minor_protected, p.is_archived, p.claimed_user_id
         FROM walk w
         JOIN persons p ON p.id = w.id
         ORDER BY p.id
         LIMIT $4`,
        [rootIds, allowSelfRoot, anchorPersonId, maxPersons + 1],
      )
    ).rows,
    privacy,
    viewer,
  );

  if (descendantRows.length > maxPersons) {
    throw new BadRequestException(`Selection exceeds ${maxPersons} visible Persons; select a narrower audience`);
  }

  const descendantIds = descendantRows.map((d) => d.id);
  const spouseRows =
    descendantIds.length > 0
      ? visibleNodes(
          (
            await tx.query<PresetPersonRow>(
              `SELECT DISTINCT p.id, p.version, p.branch_id, p.generation, p.profile_visibility, p.is_minor_protected, p.is_archived, p.claimed_user_id
               FROM spouse_links sl
               JOIN persons p ON p.id = CASE WHEN sl.person_id = ANY($1::uuid[]) THEN sl.spouse_id ELSE sl.person_id END
               WHERE (sl.person_id = ANY($1::uuid[]) OR sl.spouse_id = ANY($1::uuid[]))
                 AND sl.confidence = 'VERIFIED'
                 AND (sl.status IS NULL OR sl.status <> 'CANCELLED')
                 AND ${visibleSql}
               ORDER BY p.id
               LIMIT $2`,
              [descendantIds, maxPersons + 1],
            )
          ).rows,
          privacy,
          viewer,
        )
      : [];

  const basisMap = new Map<string, PresetPersonRow>();
  for (const row of [anchorRow, ...parentRows, ...grandparentRows, ...descendantRows, ...spouseRows]) {
    basisMap.set(row.id, row);
  }
  if (basisMap.size > maxPersons) {
    throw new BadRequestException(`Selection exceeds ${maxPersons} visible Persons; select a narrower audience`);
  }

  const memberPersonIds = new Set<string>([
    ...descendantRows.map((d) => d.id),
    ...spouseRows.map((s) => s.id),
  ]);

  return {
    anchor: anchorRow,
    basisNodes: [...basisMap.values()],
    memberPersonIds,
  };
}

export function buildViewerContext(
  userId: string,
  personId: string | null,
  roles: string[],
): ViewerContext {
  return {
    userId,
    personId: personId ?? undefined,
    roles: roles as Role[],
    isVerifiedMember: true,
  };
}

export function buildAudienceGroup(params: {
  key: CalendarAudienceGroupDto['key'];
  label: string;
  groupPersonIds: ReadonlySet<string>;
  groupUserIds: ReadonlySet<string>;
  allRecipients: ReadonlyArray<CalendarAudienceRecipientDto>;
  allUnclaimedPersonIds: ReadonlyArray<string>;
}): CalendarAudienceGroupDto {
  const recipients = params.allRecipients.filter(
    (r) =>
      params.groupUserIds.has(r.userId) ||
      (r.personId !== null && params.groupPersonIds.has(r.personId)),
  );
  const unclaimedPersonIds = params.allUnclaimedPersonIds.filter((id) =>
    params.groupPersonIds.has(id),
  );
  return {
    key: params.key,
    label: params.label,
    recipientCount: recipients.length,
    recipients,
    unclaimedPersonCount: unclaimedPersonIds.length,
    unclaimedPersonIds,
    relativesWithoutAppLabel: formatRelativesWithoutAppLabel(unclaimedPersonIds.length),
  };
}
