// ============================================================================
// User Profile, Privacy & Preferences Contracts
// ============================================================================

import { Role } from './enums.js';
import { PersonDetailDto } from './genealogy.js';

/** Self-reported account data. It grants no canonical Person or family access. */
export interface CompletePersonalProfileDto {
  fullName: string;
  nameLanguage: 'ne' | 'en';
  birthDate: { calendar: 'AD' | 'BS'; value: string };
  fatherName?: string;
  motherName?: string;
}

export interface UpdateProfileDto {
  occupation?: string;
  education?: string;
  biography?: string;
  currentAddress?: string;
  privacy?: PrivacySettingsDto;
  preferences?: NotificationPreferencesDto;
}

export type VisibilityScope = 'PUBLIC' | 'VERIFIED_COMMUNITY' | 'RELATIVES' | 'IMMEDIATE_FAMILY' | 'PRIVATE';

export interface PrivacySettingsDto {
  profileVisibility: VisibilityScope;
  contactVisibility: VisibilityScope;
  addressVisibility: VisibilityScope;
  analyticsOptOut?: boolean;
}

export interface NotificationPreferencesDto {
  pushEnabled: boolean;
  smsEnabled: boolean;
  emailEnabled: boolean;
  familyEventsEnabled: boolean;
  juthoAlertsEnabled: boolean;
  communityPostsEnabled: boolean;
  /** R1-8 / LIFE-01: birthday notifications (default true). Served by GET/PATCH /notifications/preferences. */
  birthdaysEnabled?: boolean;
}

export interface UserSessionDto {
  id: string;
  deviceName?: string;
  ipAddress?: string;
  userAgent?: string;
  createdAt: string;
  lastActiveAt?: string;
  isCurrent?: boolean;
}

export interface UserProfileDetailDto {
  id: string;
  phoneNumber: string;
  isPhoneVerified: boolean;
  personId?: string | null;
  personalProfile?: CompletePersonalProfileDto;
  onboarding?: { required: boolean; completed: boolean; familyStatus: 'UNLINKED' | 'LINKED' };
  roles: Role[];
  roleAssignments: Array<{ role: Role; branchId: string | null }>;
  person?: PersonDetailDto | null;
  privacy?: PrivacySettingsDto;
  /** Present only for 16-17 year old accounts while age enforcement is on (IAM-08). */
  minorDefaults?: { active: true; reason: 'AVAILABLE_FROM_AGE_18'; maxScope: Record<'profileVisibility' | 'contactVisibility' | 'addressVisibility' | 'dobVisibility', VisibilityScope> };
  /** True once, after a minor-registered member turns 18 and until they acknowledge it. */
  turnedAdultPromptDue?: boolean;
  preferences?: NotificationPreferencesDto;
  createdAt: string;
}

export interface DeleteAccountResponseDto {
  success: boolean;
  message: string;
  genealogyPreserved: boolean;
  /** ISO time the deletion was recorded (request time). The account is removed when the grace period ends. */
  deletedAt: string;
  /** True while the account is in the grace period. Signing in again cancels. */
  scheduled?: boolean;
  /** ISO time the worker may complete the deletion (30 days after the request). */
  deletionEffectiveAt?: string;
}
