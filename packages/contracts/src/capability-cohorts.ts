/** Cohort-eligible capabilities (R1-4). A cohort can only narrow rollout of a capability whose server flag is on. */
export const COHORT_ELIGIBLE_CAPABILITIES = ['communityReels'] as const;
export type CohortEligibleCapability = (typeof COHORT_ELIGIBLE_CAPABILITIES)[number];

export interface CapabilityCohortDto {
  key: string;
  description: string;
  memberCount: number;
  createdAt: string;
}

export interface CreateCapabilityCohortRequest {
  key: string;
  description: string;
}

export interface CapabilityCohortMemberRequest {
  userId: string;
}

export interface CapabilityRolloutDto {
  capability: CohortEligibleCapability;
  mode: 'GLOBAL' | 'COHORTS';
  cohortKeys: string[];
}

export interface SetCapabilityRolloutRequest {
  mode: 'GLOBAL' | 'COHORTS';
  cohortKeys?: string[];
}
